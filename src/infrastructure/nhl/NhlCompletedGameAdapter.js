const { createHash } = require("node:crypto");
const { assertNhlSeasonKey } = require("../../domain/statistics/statisticsPolicy");
const { EXPANDED_SCORING_VERSION, usesExpandedScoring, emptyScoringStats, addScoringStats } = require("../../domain/statistics/expandedScoringPolicy");
const { normalizeExpandedReports } = require("./normalizeExpandedReports");
const { canReuseCompletedGame, completedGameEntry, matchesCompletedGame } = require("../../domain/statistics/completedGameCachePolicy");
const { normalizeNhlGameCollection } = require("../../domain/statistics/nhlGameCollectionPolicy");
const { readNhlSeasonSchedule } = require("./NhlSeasonSchedule");
const { collectAdvancedGameStatistics } = require("./collectAdvancedGameStatistics");

const PROVIDER_NAME = "nhl-completed-games";
const PLAYER_IDENTITY_PROVIDER = "nhl";
const STATS_ORIGIN = "https://api.nhle.com";
const WEB_ORIGIN = "https://api-web.nhle.com";
const DAY_MS = 86_400_000;
const STATES = Object.freeze({ FUT: "scheduled", PRE: "pre_game", LIVE: "in_progress", CRIT: "in_progress", FINAL: "final", OFF: "final" });

function fail(message, code = "NHL_COMPLETED_SNAPSHOT_INVALID") {
  throw Object.assign(new Error(message), { code });
}
function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) fail(`NHL ${label} is invalid.`);
  return value;
}
function identity(value) {
  const result = String(value);
  if (!/^[1-9][0-9]{0,12}$/.test(result)) fail("An NHL identity is invalid.");
  return result;
}
function easternStart(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)) fail("An NHL game start is invalid.");
  const target = Date.parse(`${value}Z`);
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const p = Object.fromEntries(formatter.formatToParts(candidate).map(({ type, value: part }) => [type, part]));
    const actual = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    if (actual === target) return candidate;
    candidate += target - actual;
  }
  fail("An NHL game start is ambiguous.");
}

function createNhlCompletedGameAdapter({ fetchImpl = fetch, nowMs = Date.now, readCatalogPlayers, completedGameCache = null, expandedScoringEnabled = false, advancedStatisticsEnabled = false, timeoutMs = 20_000, retryDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (typeof fetchImpl !== "function" || typeof nowMs !== "function" || typeof readCatalogPlayers !== "function" || typeof retryDelay !== "function") throw new TypeError("NHL completed-game statistics require fetch, clock and catalog readers.");
  integer(timeoutMs, "request timeout", 1);
  if (completedGameCache !== null && (typeof completedGameCache.read !== "function" || typeof completedGameCache.save !== "function")) throw new TypeError("A completed-game cache requires read and save methods.");
  let gameStateSnapshot = null;
  let refreshWindowSchedule = null;
  let webRequestGate = Promise.resolve();
  let lastWebRequestAtMs = null;

  async function paceWebRequest() {
    const previous = webRequestGate;
    let release;
    webRequestGate = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      const delayMs = lastWebRequestAtMs === null ? 0 : Math.max(0, lastWebRequestAtMs + 350 - nowMs());
      if (delayMs > 0) await retryDelay(delayMs);
      lastWebRequestAtMs = nowMs();
    } finally { release(); }
  }

  function rateLimitDelay(response) {
    const raw = response.headers?.get?.("retry-after");
    const seconds = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
    const date = typeof raw === "string" ? Date.parse(raw) : NaN;
    const delayMs = seconds !== null ? seconds * 1000 : Number.isFinite(date) ? date - nowMs() : 30_000;
    // A long provider hold must fail this capture instead of retrying before it expires.
    if (delayMs > 60_000) fail("The NHL service requires a later refresh.", "NHL_COMPLETED_REQUEST_RATE_LIMITED");
    return Math.max(1000, delayMs);
  }

  async function json(url) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (new URL(url).origin === WEB_ORIGIN) await paceWebRequest();
        const response = await fetchImpl(url, { headers: { "User-Agent": "hundo-leago/1.0", Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
        if (!response.ok) {
          if (response.status === 429) throw Object.assign(new Error("NHL service temporarily unavailable."), { retryAfterMs: rateLimitDelay(response) });
          if (response.status >= 500) throw new Error("NHL service temporarily unavailable.");
          fail("The NHL request was rejected.", "NHL_COMPLETED_REQUEST_REJECTED");
        }
        return await response.json();
      } catch (error) {
        const rejectedContract = typeof error.code === "string" && error.code.startsWith("NHL_");
        if (rejectedContract || attempt === 2 || error instanceof SyntaxError) throw error;
        await retryDelay(error.retryAfterMs ?? 250 * (2 ** attempt));
      }
    }
  }

  async function pages(resource, expression) {
    const sort = resource === "game"
      ? [{ property: "id", direction: "ASC" }]
      : [{ property: "playerId", direction: "ASC" }, { property: "gameId", direction: "ASC" }];
    const limit = resource === "game" ? 1 : 100;
    const query = new URLSearchParams({ start: "0", limit: String(limit), cayenneExp: expression, sort: JSON.stringify(sort) });
    if (resource !== "game") { query.set("isAggregate", "false"); query.set("isGame", "true"); }
    const page = await json(`${STATS_ORIGIN}/stats/rest/en/${resource}?${query}`);
    integer(page?.total, "page total");
    // An ignored equality filter must not fan out into a whole-season read.
    if (page.total > limit || (resource === "game" && page.total !== 1)) fail("The NHL single-game response exceeded its expected coverage.");
    if (!Array.isArray(page.data) || page.data.length !== page.total) fail("The NHL response is incomplete.");
    return page.data;
  }

  async function perGameReports(resource, games) {
    const rows = [];
    // The provider currently accepts single equality filters only. Keep the
    // fan-out bounded and reject a response containing another game's rows.
    for (let offset = 0; offset < games.length; offset += 4) {
      const batch = await Promise.all(games.slice(offset, offset + 4).map(async game => {
        const result = await pages(resource, `gameId=${game.id}`);
        if (result.some(row => String(row.gameId) !== game.id)) fail("NHL statistics include an unrequested game.");
        return result;
      }));
      rows.push(...batch.flat());
    }
    return rows;
  }

  async function boxscore(game, season) {
    const box = await json(`${WEB_ORIGIN}/v1/gamecenter/${game.id}/boxscore`);
    if (identity(box?.id) !== game.id || String(box.season) !== season || box.gameType !== 2 || Date.parse(box.startTimeUTC) !== game.startsAtMs || identity(box.homeTeam?.id) !== game.homeTeamId || identity(box.awayTeam?.id) !== game.awayTeamId) fail("The NHL boxscore does not match its season and scheduled game.");
    // Schedule state 6 can persist while the boxscore moves from FINAL to OFF.
    // Detailed reports can still be absent in that interval. Keep the existing
    // state-7 totals cutoff and represent its scoring as pending, with zero
    // provisional observations, rather than rejecting every confirmed game.
    const state = box.gameScheduleState === "PPD" ? "postponed"
      : game.awaitingOfficialStatistics && STATES[box.gameState] === "final" ? "in_progress" : STATES[box.gameState];
    if (!state) fail("The NHL game state is unsupported.");
    const players = new Map();
    if (state === "final") {
      for (const side of ["homeTeam", "awayTeam"]) {
        const stats = box.playerByGameStats?.[side];
        if (!Array.isArray(stats?.forwards) || !Array.isArray(stats?.defense)) fail("A completed NHL boxscore has no complete skater list.");
        const teamPlayers = [...stats.forwards, ...stats.defense];
        if (teamPlayers.length < 1) fail("A completed NHL boxscore has no skaters.");
        for (const row of teamPlayers) {
          const id = identity(row.playerId);
          if (players.has(id)) fail("An NHL boxscore repeats a skater.");
          const goals = integer(row.goals, "goals"), assists = integer(row.assists, "assists");
          if (row.points !== goals + assists) fail("An NHL boxscore has inconsistent points.");
          players.set(id, { goals, assists, teamId: identity(box[side].id) });
        }
      }
    }
    return { game, state, players };
  }

  async function fetchLiveSnapshot({ nhlSeasonKey, requiredPlayers, requiredPlayerGames = [] } = {}) {
    const season = assertNhlSeasonKey(nhlSeasonKey);
    const expanded = expandedScoringEnabled && usesExpandedScoring(season);
    const expandedTotals = new Map();
    const expandedGames = new Map();
    const startedAtMs = integer(nowMs(), "capture time");
    if (!Array.isArray(requiredPlayers) || !Array.isArray(requiredPlayerGames)) fail("Required NHL identities are missing.");
    const catalog = readCatalogPlayers();
    if (!Array.isArray(catalog) || catalog.length === 0) fail("The NHL player catalog is unavailable.");
    const totals = new Map();
    for (const player of catalog) {
      const id = identity(player.providerPlayerId);
      if (totals.has(id)) fail("The NHL catalog contains duplicate identities.");
      totals.set(id, { playerId: id, gamesPlayed: 0, goals: 0, assists: 0 });
      if (expanded) expandedTotals.set(id, emptyScoringStats());
    }
    for (const required of requiredPlayers) if (!totals.has(identity(required.providerPlayerId))) fail("A required NHL player is missing from the catalog.");
    const schedule = await readNhlSeasonSchedule({ season, nowMs: startedAtMs, json });
    const cachedGames = completedGameCache?.read({ season, expanded }) || new Map();
    const scheduledIds = new Set(schedule.map(game => game.id));
    for (const [gameId, entry] of cachedGames) {
      if (scheduledIds.has(gameId)) continue;
      let validated = false;
      try {
        const [id, startsAtMs, homeTeamId, awayTeamId] = JSON.parse(entry.identity);
        validated = id === gameId && Number.isSafeInteger(startsAtMs) && Number.isSafeInteger(entry.checkedAtMs) &&
          entry.checkedAtMs >= startsAtMs && entry.checkedAtMs <= startedAtMs && entry.data?.rows?.length > 0 &&
          (!expanded || entry.data?.categories?.length > 0) && matchesCompletedGame({ entry,
            game: { id, startsAtMs, homeTeamId, awayTeamId }, season, expanded });
      } catch { /* Invalid cache entries cannot establish completed-game proof. */ }
      if (validated) fail("The NHL season schedule omitted a previously collected game.");
    }
    const games = new Map();
    for (let offset = 0; offset < schedule.length; offset += 4) {
      const batch = await Promise.all(schedule.slice(offset, offset + 4).map(async scheduled => {
        const { id, startsAtMs, homeTeamId, awayTeamId } = scheduled;
        const game = { id, startsAtMs, homeTeamId, awayTeamId, final: false, awaitingOfficialStatistics: false };
        // A previous validated state-7 capture remains reusable only under the
        // existing correction deadline and a fresh matching OFF schedule.
        if (scheduled.gameState === "OFF" && scheduled.gameScheduleState === "OK" &&
            canReuseCompletedGame({ entry: cachedGames.get(id), game: { ...game, final: true }, season, expanded, nowMs: startedAtMs })) {
          return { ...game, final: true };
        }
        if (startsAtMs > startedAtMs && ["FUT", "PRE"].includes(scheduled.gameState)) return game;
        const rows = await pages("game", `id=${id}`);
        const row = rows[0];
        if (rows.length !== 1 || identity(row?.id) !== id || String(row.season) !== season || row.gameType !== 2 ||
            easternStart(row.easternStartTime) !== startsAtMs || identity(row.homeTeamId) !== homeTeamId ||
            identity(row.visitingTeamId) !== awayTeamId || !Number.isSafeInteger(row.gameStateId)) {
          fail("NHL schedule identities are inconsistent.");
        }
        return { ...game, final: row.gameStateId === 7, awaitingOfficialStatistics: row.gameStateId === 6 };
      }));
      for (const game of batch) games.set(game.id, game);
    }
    const completed = [...games.values()].filter((game) => game.final);
    const cacheUpdates = [];
    const appearancesByPlayer = new Map();
    if (completed.some((game) => game.startsAtMs > startedAtMs)) fail("A completed NHL game starts in the future.");
    // Restrict rows to explicitly completed games and verify each game, including zero scorers.
    for (let offset = 0; offset < completed.length; offset += 200) {
      const batch = completed.slice(offset, offset + 200);
      const reusable = batch.filter(game => canReuseCompletedGame({ entry: cachedGames.get(game.id), game, season, expanded, nowMs: startedAtMs }));
      const reusableIds = new Set(reusable.map(game => game.id));
      const fetchBatch = batch.filter(game => !reusableIds.has(game.id));
      const freshRows = await perGameReports("skater/summary", fetchBatch);
      const rows = [...freshRows, ...reusable.flatMap(game => cachedGames.get(game.id).data.rows)]
        .sort((a, b) => a.playerId - b.playerId || a.gameId - b.gameId);
      if (rows.length === 0) fail("Completed NHL games have no statistics.");
      for (const game of reusable) {
        for (const [key, value] of cachedGames.get(game.id).data.categories) expandedGames.set(key, value);
      }
      if (expanded && fetchBatch.length) {
        // Recent games are reread on every capture; cached historical games are
        // periodically reconciled for corrections without duplicating API work.
        const realtime = await perGameReports("skater/realtime", fetchBatch);
        const scoring = await perGameReports("skater/scoringpergame", fetchBatch);
        const penalties = await perGameReports("skater/penalties", fetchBatch);
        const penaltyShots = await perGameReports("skater/penaltyShots", fetchBatch);
        const penaltyShotLandings = [];
        for (const gameId of new Set(penaltyShots.filter((row) => row.penaltyShotsGoals > 0).map((row) => String(row.gameId)))) {
          const landing = await json(`${WEB_ORIGIN}/v1/gamecenter/${gameId}/landing`);
          if (String(landing.id) !== gameId || String(landing.season) !== season || landing.gameType !== 2) fail("NHL penalty-shot evidence has a mismatched game.");
          penaltyShotLandings.push(landing);
        }
        const categories = normalizeExpandedReports({ summary: freshRows, realtime, scoring, penalties, penaltyShots, penaltyShotLandings });
        for (const [key, value] of categories) expandedGames.set(key, value);
      }
      const seen = new Set();
      const appearances = new Map(batch.map(({ id }) => [id, 0]));
      for (const row of rows) {
        const id = identity(row.playerId);
        const gameId = identity(row.gameId);
        const pair = `${gameId}:${id}`;
        if (seen.has(pair) || !appearances.has(gameId)) fail("NHL statistics repeat a player-game or include an unrequested game.");
        seen.add(pair);
        const gp = integer(row.gamesPlayed, "games played", 1), goals = integer(row.goals, "goals"), assists = integer(row.assists, "assists");
        if (gp !== 1 || row.points !== goals + assists) fail("NHL game statistics are inconsistent.");
        appearances.set(gameId, appearances.get(gameId) + 1);
        const total = totals.get(id);
        if (total) {
          total.gamesPlayed += gp; total.goals += goals; total.assists += assists;
          if (expanded) addScoringStats(expandedTotals.get(id), expandedGames.get(pair));
        }
        if (!["H", "R"].includes(row.homeRoad)) fail("An NHL player-game team is missing.");
        const game = games.get(gameId);
        const playerAppearances = appearancesByPlayer.get(id) || [];
        playerAppearances.push({ game, teamId: row.homeRoad === "H" ? game.homeTeamId : game.awayTeamId, goals, assists });
        appearancesByPlayer.set(id, playerAppearances);
      }
      if ([...appearances.values()].some((count) => count < 30 || count > 40)) fail("Completed NHL game coverage is incomplete.");
      for (const game of completedGameCache ? fetchBatch : []) {
        const gameRows = freshRows.filter(row => String(row.gameId) === game.id);
        cacheUpdates.push({ gameId: game.id, ...completedGameEntry({ game, season, expanded, checkedAtMs: startedAtMs,
          data: { rows: gameRows, categories: expanded ? gameRows.map(row => {
            const key = `${game.id}:${row.playerId}`;
            return [key, expandedGames.get(key)];
          }) : [] } }) });
      }
    }
    const boxscores = new Map();
    const getBox = async (game) => {
      if (!boxscores.has(game.id)) boxscores.set(game.id, await boxscore(game, season));
      return boxscores.get(game.id);
    };
    const coverage = [], playerGameRows = [];
    const landings = new Map();
    for (let offset = 0; offset < requiredPlayers.length; offset += 4) {
      await Promise.all(requiredPlayers.slice(offset, offset + 4).map(async (player) => {
        const id = identity(player.providerPlayerId);
        landings.set(id, await json(`${WEB_ORIGIN}/v1/player/${id}/landing`));
      }));
    }
    for (const player of requiredPlayers) {
      const playerId = identity(player.providerPlayerId);
      const landing = landings.get(playerId);
      if (identity(landing?.playerId) !== playerId || !["C", "L", "R", "D"].includes(landing.position)) fail("NHL player identity or position is invalid.");
      const teamId = landing.currentTeamId == null ? null : identity(landing.currentTeamId);
      if (teamId === null && landing.isActive !== false) fail("The NHL player has no affirmative team disposition.");
      const selected = new Map((appearancesByPlayer.get(playerId) || []).map((entry) => [entry.game.id, entry]));
      for (const game of games.values()) {
        if (!selected.has(game.id) && game.startsAtMs >= startedAtMs - 8 * DAY_MS && game.startsAtMs <= startedAtMs + DAY_MS && (game.homeTeamId === teamId || game.awayTeamId === teamId)) selected.set(game.id, { game, teamId });
      }
      for (const required of requiredPlayerGames.filter((row) => row.playerId === player.playerId)) {
        const game = games.get(String(required.nhlGameId));
        const historicalTeam = identity(required.providerTeamId);
        if (!game || required.providerPlayerId !== player.providerPlayerId || game.startsAtMs !== required.nhlGameScheduledStartsAtMs || ![game.homeTeamId, game.awayTeamId].includes(historicalTeam)) fail("A required historical NHL game binding changed.");
        if (!selected.has(game.id)) selected.set(game.id, { game, teamId: historicalTeam });
        else if (selected.get(game.id).teamId !== historicalTeam) fail("A required historical player-game changed team.");
      }
      const entries = [];
      for (const selectedGame of selected.values()) {
        const { game, teamId: gameTeamId } = selectedGame;
        const box = Object.hasOwn(selectedGame, "goals") && game.startsAtMs < startedAtMs - 8 * DAY_MS
          ? { state: "final", players: new Map([[playerId, { goals: selectedGame.goals, assists: selectedGame.assists, teamId: gameTeamId }]]) }
          : await getBox(game);
        // A newly completed game requires a new consistent aggregate capture.
        if (game.final !== (box.state === "final")) fail("The NHL game changed state during the snapshot.");
        const stats = box.players.get(playerId);
        if (stats && stats.teamId !== gameTeamId) fail("An NHL player-game team binding changed.");
        // Complete team boxscores affirm a non-participant's zero, including scratches.
        const goals = stats?.goals ?? 0, assists = stats?.assists ?? 0;
        if (Object.hasOwn(selectedGame, "goals") && (goals !== selectedGame.goals || assists !== selectedGame.assists)) fail("NHL totals and player-game evidence disagree.");
        const entry = { providerTeamId: gameTeamId, nhlGameId: game.id, nhlGameScheduledStartsAtMs: game.startsAtMs, observedGameState: box.state };
        if (gameTeamId !== teamId && Object.hasOwn(selectedGame, "goals")) {
          // An actual completed appearance is distinct from a current-team
          // schedule inference. Preserve its old team and all weekly points.
          if (!game.final || !stats) fail("Historical NHL participation has no matching final player evidence.");
          entry.completedParticipation = { providerPlayerId: playerId, providerTeamId: gameTeamId,
            nhlGameId: game.id, nhlGameScheduledStartsAtMs: game.startsAtMs, gamesPlayed: 1, goals, assists };
        }
        entries.push(entry);
        playerGameRows.push({ playerId, nhlGameId: game.id, nhlGameScheduledStartsAtMs: game.startsAtMs, observedGameState: box.state, goals, assists, sourceUpdatedAtMs: startedAtMs });
      }
      coverage.push({ playerId: player.playerId, providerPlayerId: player.providerPlayerId, providerTeamId: teamId, disposition: entries.length ? "expected_game" : teamId === null ? "no_team" : "no_due_game", games: entries });
    }
    // Include every NHL game, even if no required player belongs to either team.
    // A final scoreboard is not enough: state-7 games have had all reports
    // validated above; other due games remain pending until a later capture.
    const pendingGames = [];
    const nextStartAtMs = Math.min(...[...games.values()].filter(game => !game.final && game.startsAtMs > startedAtMs).map(game => game.startsAtMs));
    for (const game of games.values()) {
      if (game.final) continue;
      // Save due games plus the next day's schedule (or the next start on an
      // off day), not the entire future season in every half-hour capture.
      if (game.startsAtMs > startedAtMs + DAY_MS && game.startsAtMs !== nextStartAtMs) continue;
      const state = game.startsAtMs > startedAtMs ? "scheduled" : (await getBox(game)).state;
      if (state === "final") fail("The NHL game changed state during the snapshot.");
      if (!["final", "postponed", "cancelled"].includes(state)) pendingGames.push({ nhlGameId: game.id, startsAtMs: game.startsAtMs });
    }
    const nhlGameCollection = normalizeNhlGameCollection({ schemaVersion: 1, pendingGames });
    const capturedAtMs = integer(nowMs(), "capture time");
    if (capturedAtMs < startedAtMs || capturedAtMs - startedAtMs > 5 * 60_000) fail("NHL snapshot capture exceeded its consistency window.");
    const expandedScoring = expanded ? {
      scoringRuleVersion: EXPANDED_SCORING_VERSION,
      totalsRows: [...expandedTotals].map(([playerId, scoringStats]) => ({ playerId, scoringStats })),
      playerGameRows: playerGameRows.map((row) => ({ playerId: row.playerId, nhlGameId: row.nhlGameId,
        gamesPlayed: expandedGames.has(`${row.nhlGameId}:${row.playerId}`) ? 1 : 0,
        scoringStats: expandedGames.get(`${row.nhlGameId}:${row.playerId}`) || emptyScoringStats() })),
    } : undefined;
    const sourceVersion = `nhl-completed-v1:${createHash("sha256").update(JSON.stringify({ season, completed: completed.map(({ id }) => id), totals: [...totals.values()], coverage, playerGameRows, nhlGameCollection, ...(expanded ? { expandedScoring } : {}) })).digest("hex")}`;
    if (completedGameCache && expanded && advancedStatisticsEnabled) {
      const entries = new Map(completed.map(game => [game.id, cachedGames.get(game.id)]));
      for (const entry of cacheUpdates) {
        const previous = entries.get(entry.gameId);
        entries.set(entry.gameId, previous?.identity === entry.identity ? { ...previous, ...entry } : entry);
      }
      // Core evidence is already complete. Optional reports have independent
      // freshness and must not extend the core cache's correction deadline.
      try {
        const supplemental = await collectAdvancedGameStatistics({ entries, fetchImpl, checkedAtMs: startedAtMs });
        const merged = new Map(cacheUpdates.map(entry => [entry.gameId, entry]));
        for (const entry of supplemental) merged.set(JSON.parse(entry.identity)[0], { ...entry, gameId: JSON.parse(entry.identity)[0] });
        cacheUpdates.splice(0, cacheUpdates.length, ...merged.values());
      } catch { /* Optional collection never rejects an otherwise valid FP capture. */ }
    }
    if (completedGameCache && cacheUpdates.length) completedGameCache.save(cacheUpdates);
    gameStateSnapshot = { season, observedAtMs: startedAtMs, sourceVersion, games: new Map([...boxscores].map(([id, box]) => [id, { nhlGameId: id, nhlGameScheduledStartsAtMs: box.game.startsAtMs, observedGameState: box.state }])) };
    const coverageSchemaVersion = coverage.some((player) => player.games.some((game) => game.completedParticipation)) ? 2 : 1;
    return { provider: PROVIDER_NAME, sourceVersion, capturedAtMs, totalsSourceUpdatedAtMs: startedAtMs, totalsRows: [...totals.values()], playerGameRows, playerGameCoverage: { schemaVersion: coverageSchemaVersion, throughAtMs: capturedAtMs, players: coverage }, nhlGameCollection, ...(expanded ? { expandedScoring } : {}) };
  }

  async function fetchGameStates({ nhlSeasonKey, requestedAtMs, games }) {
    if (!gameStateSnapshot || gameStateSnapshot.season !== nhlSeasonKey || requestedAtMs < gameStateSnapshot.observedAtMs || requestedAtMs - gameStateSnapshot.observedAtMs > 5 * 60_000) fail("NHL game-state evidence awaits the next scheduled refresh.", "NHL_GAME_STATE_AWAITING_REFRESH");
    const result = games.map((game) => {
      const observed = gameStateSnapshot.games.get(game.nhlGameId);
      if (!observed || observed.nhlGameScheduledStartsAtMs !== game.nhlGameScheduledStartsAtMs) fail("NHL game-state coverage is incomplete.");
      if (["scheduled", "pre_game"].includes(observed.observedGameState) && observed.nhlGameScheduledStartsAtMs <= requestedAtMs) fail("An NHL game may have started after observation.", "NHL_GAME_STATE_AWAITING_REFRESH");
      return observed;
    });
    return { provider: PROVIDER_NAME, sourceVersion: gameStateSnapshot.sourceVersion, observedAtMs: gameStateSnapshot.observedAtMs, games: result };
  }
  async function isGameRefreshWindow({ nhlSeasonKey, scheduledForMs }) {
    const season = assertNhlSeasonKey(nhlSeasonKey), observedAtMs = integer(nowMs(), "schedule observation time");
    integer(scheduledForMs, "refresh slot");
    if (scheduledForMs > observedAtMs) fail("A refresh slot cannot be in the future.");
    const startDate = new Date(observedAtMs - DAY_MS).toISOString().slice(0, 10);
    if (!refreshWindowSchedule || refreshWindowSchedule.season !== season || refreshWindowSchedule.startDate !== startDate ||
        observedAtMs < refreshWindowSchedule.observedAtMs || observedAtMs - refreshWindowSchedule.observedAtMs >= 10 * 60_000) {
      const schedule = await json(`${WEB_ORIGIN}/v1/schedule/${startDate}`);
      const today = new Date(observedAtMs).toISOString().slice(0, 10);
      if (!Array.isArray(schedule?.gameWeek) || !schedule.gameWeek.some(day => day.date === startDate) || !schedule.gameWeek.some(day => day.date === today)) fail("The NHL refresh schedule is incomplete.");
      const seen = new Set(), games = [];
      for (const day of schedule.gameWeek) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !Array.isArray(day.games)) fail("The NHL refresh schedule is malformed.");
        for (const game of day.games) {
          if (String(game.season) !== season || game.gameType !== 2) continue;
          const id = identity(game.id), startsAtMs = Date.parse(game.startTimeUTC);
          if (seen.has(id) || !Number.isSafeInteger(startsAtMs) || typeof game.gameState !== "string") fail("The NHL refresh schedule has invalid game identities.");
          seen.add(id); games.push({ startsAtMs, state: game.gameState });
        }
      }
      refreshWindowSchedule = { season, startDate, observedAtMs, games };
    }
    return refreshWindowSchedule.games.some(game => ["LIVE", "CRIT"].includes(game.state) ||
      (scheduledForMs >= game.startsAtMs - 30 * 60_000 && scheduledForMs <= game.startsAtMs + 6 * 60 * 60_000));
  }
  return Object.freeze({ fetchLiveSnapshot, fetchGameStates, isGameRefreshWindow });
}

module.exports = { PROVIDER_NAME, PLAYER_IDENTITY_PROVIDER, createNhlCompletedGameAdapter, easternStart };
