const { calculateExpandedScore, emptyScoringStats, addScoringStats } = require("../../domain/statistics/expandedScoringPolicy");
const { createDailyPoolRanker } = require("./createDailyPoolRanker");
const { vancouverDate } = require("../../daily/vancouverDate");
const { normalizeExpandedReports } = require("./normalizeExpandedReports");
const { easternStart } = require("./NhlCompletedGameAdapter");
const { readNhlGameReports } = require("./readNhlGameReports");
const { eligibleGames, SLATE_SELECTION_VERSION } = require("../../daily/dailySchedule");

const WEB = "https://api-web.nhle.com/v1";
const STATS = "https://api.nhle.com/stats/rest/en";
const MINUTE = 60_000;
const DAY = 86_400_000;
const excluded = state => ["PPD", "CNCL", "CANC"].includes(state);
const positions = { C: "C", L: "LW", R: "RW", D: "D" };
const completedIdentityFields = ["id", "season", "gameType", "startsAtMs", "homeTeamId", "awayTeamId", "homeTeam", "awayTeam"];
const completedIdentity = game => JSON.stringify(completedIdentityFields.map(key => game[key]));

function unavailable(rejected = false) {
  const error = Object.assign(new Error("Daily is waiting for complete NHL data."), { code: "HUNDO_DAILY_FEED_UNAVAILABLE", status: 503 });
  if (rejected) Object.defineProperty(error, "nhlRequestRejected", { value: true });
  return error;
}
function check(condition) {
  if (!condition) throw unavailable();
}
function nhlId(value) {
  check(/^[1-9]\d{0,12}$/.test(String(value)));
  return String(value);
}
function finishedBoxPlayers(box, game) {
  check(String(box.id) === game.id && String(box.season) === game.season && box.gameType === game.gameType &&
    ["OFF", "FINAL"].includes(box.gameState) && Date.parse(box.startTimeUTC) === game.startsAtMs);
  const players = new Map();
  for (const side of ["homeTeam", "awayTeam"]) {
    check(box[side]?.abbrev === game[side] && String(box[side].id) === game[side + "Id"]);
    const lines = box.playerByGameStats?.[side];
    check(Array.isArray(lines?.forwards) && Array.isArray(lines.defense) && lines.forwards.length && lines.defense.length);
    for (const row of [...lines.forwards, ...lines.defense]) {
      const id = nhlId(row.playerId);
      check(!players.has(id) && Number.isSafeInteger(row.goals) && row.goals >= 0 &&
        Number.isSafeInteger(row.assists) && row.assists >= 0 && row.points === row.goals + row.assists);
      players.set(id, { ...row, team: game[side] });
    }
  }
  return players;
}

function createHundoDailyFeed({ fetchImpl = fetch, nowMs = Date.now, timeoutMs = 8000 } = {}) {
  const cache = new Map();
  const pending = new Map();
  const recentSchedules = new Map();
  const collectedGames = new Map();
  const queue = [];
  let active = 0;

  // Share requests between rooms and tabs. Limit network concurrency across all slates.
  async function json(url, expectedRedirect) {
    if (active >= 4) {
      check(queue.length < 64);
      await new Promise(resolve => queue.push(resolve));
    } else active++;
    try {
      const options = { headers: { Accept: "application/json", "User-Agent": "hundo-leago/1.0" },
        signal: AbortSignal.timeout(timeoutMs), redirect: expectedRedirect ? "manual" : "error" };
      let response = await fetchImpl(url, options);
      if (expectedRedirect && [301, 302, 307, 308].includes(response.status)) {
        // /current redirects to the NHL's active roster. Never substitute a historical season roster.
        check(new URL(response.headers.get("location"), url).href === expectedRedirect);
        response = await fetchImpl(expectedRedirect, { ...options, redirect: "error" });
      }
      if (response.status === 400) throw unavailable(true);
      check(response.ok);
      return await response.json();
    } catch (error) { throw unavailable(error?.nhlRequestRejected === true); }
    finally {
      if (queue.length) queue.shift()();
      else active--;
    }
  }

  async function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && hit.until > nowMs()) {
      if (hit.failed) throw unavailable(hit.rejected);
      return hit.value;
    }
    if (pending.has(key)) return pending.get(key);
    check(pending.size < 128);
    const task = (async () => {
      try {
        const value = await load();
        cache.set(key, { value, until: nowMs() + ttl });
        return value;
      } catch (error) {
        // Repeating a rejected stats query for each room cannot repair its format.
        const rejected = error?.nhlRequestRejected === true;
        const retryMs = rejected && key.startsWith("stats:") ? 5 * MINUTE : 15_000;
        cache.set(key, { failed: true, rejected, until: nowMs() + retryMs });
        throw unavailable(rejected);
      } finally {
        while (cache.size > 256) cache.delete(cache.keys().next().value);
      }
    })();
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); }
  }

  function dayGames(date) {
    check(typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date));
    const midnight = Date.parse(date + "T00:00:00Z");
    check(Number.isSafeInteger(midnight) && new Date(midnight).toISOString().startsWith(date));
    return cached("schedule:" + date, MINUTE, async () => {
      const body = await json(WEB + "/schedule/" + date);
      const nextDate = new Date(midnight + DAY).toISOString().slice(0, 10);
      const games = [];
      const ids = new Set(), scheduledIds = new Set();
      // The NHL groups games by its Eastern calendar. The Vancouver date can extend into the next group.
      for (const dayLabel of [date, nextDate]) {
        const day = body?.gameWeek?.find(row => row.date === dayLabel);
        check(Array.isArray(day?.games) && day.games.length <= 32);
        for (const raw of day.games) {
          if (![1, 2, 3].includes(raw.gameType)) continue;
          const startsAtMs = Date.parse(raw.startTimeUTC);
          check(Number.isSafeInteger(startsAtMs));
          // Date reports can also include games outside this Vancouver slate.
          scheduledIds.add(nhlId(raw.id));
          if (vancouverDate(startsAtMs) !== date) continue;
          const id = nhlId(raw.id), season = String(raw.season);
          const homeTeam = raw.homeTeam?.abbrev, awayTeam = raw.awayTeam?.abbrev;
          check(!ids.has(id) && /^\d{8}$/.test(season) && /^[A-Z]{2,3}$/.test(homeTeam) &&
            /^[A-Z]{2,3}$/.test(awayTeam) && homeTeam !== awayTeam);
          check(excluded(raw.gameScheduleState) || (raw.gameScheduleState === "OK" &&
            ["FUT", "PRE", "LIVE", "CRIT", "FINAL", "OFF"].includes(raw.gameState)));
          ids.add(id);
          games.push({ id, season, gameType: raw.gameType, startsAtMs, homeTeam, awayTeam,
            homeTeamId: nhlId(raw.homeTeam.id), awayTeamId: nhlId(raw.awayTeam.id), gameState: raw.gameState,
            excluded: excluded(raw.gameScheduleState) });
        }
      }
      games.sort((a, b) => a.startsAtMs - b.startsAtMs || a.id.localeCompare(b.id));
      // Only a completed, validated provider response renews this timestamp.
      recentSchedules.set(date, { games, checkedAt: nowMs() });
      while (recentSchedules.size > 16) recentSchedules.delete(recentSchedules.keys().next().value);
      return { games, scheduledIds };
    });
  }

  async function getSchedule(date, { allowRecentOnFailure = false } = {}) {
    let scheduled;
    try { scheduled = (await dayGames(date)).games; }
    catch (error) {
      const recent = recentSchedules.get(date);
      // A brief NHL outage must not interrupt an established auction. Creation
      // and maintenance still require fresh data; bids get at most two minutes
      // from the last actual check, including the normal one-minute cache TTL.
      if (!allowRecentOnFailure || !recent || nowMs() - recent.checkedAt >= 2 * MINUTE) throw error;
      scheduled = recent.games;
    }
    const games = scheduled.filter(game => !game.excluded);
    return games.length ? { date, firstGameAt: games[0].startsAtMs, games } : null;
  }

  function teamRoster(team, season) {
    return cached("roster:" + team + ":" + season, 5 * MINUTE, async () => {
      const base = WEB + "/roster/" + team + "/";
      const body = await json(base + "current", base + season);
      const players = [];
      for (const group of ["forwards", "defensemen"]) {
        check(Array.isArray(body?.[group]) && body[group].length > 0);
        for (const row of body[group]) {
          const position = positions[row.positionCode];
          check(position && (position === "D") === (group === "defensemen"));
          const name = [row.firstName?.default, row.lastName?.default];
          check(name.every(part => typeof part === "string" && part.trim().length));
          players.push({ id: nhlId(row.id), name: name.map(part => part.trim()).join(" "), position, team, lineupStatus: "projected" });
        }
      }
      return players;
    });
  }

  function confirmedLineup(game) {
    return cached("lineup:" + game.id, MINUTE, async () => {
      const body = await json(WEB + "/gamecenter/" + game.id + "/play-by-play");
      check(String(body?.id) === game.id && String(body.season) === game.season && body.gameType === game.gameType &&
        String(body.homeTeam?.id) === game.homeTeamId && String(body.awayTeam?.id) === game.awayTeamId);
      const spots = body.rosterSpots ?? [];
      check(Array.isArray(spots) && spots.length <= 60);
      const players = [];
      for (const row of spots) {
        if (row.positionCode === "G") continue;
        const home = String(row.teamId) === game.homeTeamId;
        const position = positions[row.positionCode];
        check((home || String(row.teamId) === game.awayTeamId) && position);
        const name = [row.firstName?.default, row.lastName?.default];
        check(name.every(part => typeof part === "string" && part.trim().length));
        players.push({ id: nhlId(row.playerId), name: name.map(part => part.trim()).join(" "), position,
          team: home ? game.homeTeam : game.awayTeam, opponent: home ? game.awayTeam : game.homeTeam, lineupStatus: "confirmed" });
      }
      check(new Set(players.map(player => player.id)).size === players.length);
      // An empty or partially posted pregame roster is not a confirmed lineup.
      const complete = [game.homeTeam, game.awayTeam].every(team => {
        const skaters = players.filter(p => p.team === team);
        return skaters.length >= 15 && skaters.length <= 20 && skaters.some(p => p.position === "D");
      });
      if (complete) return players;
      check(["FUT", "PRE"].includes(body.gameState));
      return null;
    });
  }

  async function getSlate(date, { eligibleAfterMs, gameIds, disqualifiedGameIds = [] } = {}) {
    let schedule = await getSchedule(date);
    if (!schedule) return null;
    if (eligibleAfterMs !== undefined) {
      const permitted = gameIds && new Set(gameIds), disqualified = new Set(disqualifiedGameIds);
      const games = eligibleGames(schedule, eligibleAfterMs, nowMs()).filter(game =>
        (!permitted || permitted.has(game.id)) && !disqualified.has(game.id));
      if (!games.length) return null;
      schedule = { ...schedule, firstGameAt: games[0].startsAtMs, games,
        selectionVersion: SLATE_SELECTION_VERSION, eligibleAfterMs,
        selectedGameIds: gameIds ? [...gameIds] : games.map(game => game.id),
        disqualifiedGameIds: gameIds ? gameIds.filter(id => !games.some(game => game.id === id)) : [] };
    }
    const rows = await Promise.all(schedule.games.map(async game => {
      const confirmed = await confirmedLineup(game);
      if (confirmed) return confirmed.map(player => ({ ...player, ...(eligibleAfterMs === undefined ? {} : { gameIds: [game.id] }) }));
      const sides = [[game.homeTeam, game.awayTeam], [game.awayTeam, game.homeTeam]];
      return (await Promise.all(sides.map(async ([team, opponent]) =>
        (await teamRoster(team, game.season)).map(player => ({ ...player, opponent,
          ...(eligibleAfterMs === undefined ? {} : { gameIds: [game.id] }) }))))).flat();
    }));
    const byPlayer = new Map();
    for (const player of rows.flat()) {
      const previous = byPlayer.get(player.id);
      if (previous) {
        check(previous.team === player.team && previous.position === player.position && previous.opponent !== player.opponent);
        byPlayer.set(player.id, { ...player, opponent: previous.opponent + " / " + player.opponent,
          ...(eligibleAfterMs === undefined ? {} : { gameIds: [...previous.gameIds, ...player.gameIds] }),
          lineupStatus: previous.lineupStatus === "confirmed" ? player.lineupStatus : "projected" });
      } else byPlayer.set(player.id, player);
    }
    const players = [...byPlayer.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { ...schedule, players };
  }

  async function gameStates(ids) {
    const gameIds = ids.map(nhlId);
    check(gameIds.length > 0 && gameIds.length <= 64 && new Set(gameIds).size === gameIds.length);
    const rows = [];
    // NHL state metadata still requires exact game IDs. Share across overlapping rooms.
    for (const id of gameIds) {
      rows.push(await cached("state:" + id, MINUTE, async () => {
        const query = new URLSearchParams({ cayenneExp: "id=" + id, start: "0", limit: "100",
          sort: JSON.stringify([{ property: "id", direction: "ASC" }]) });
        const page = await json(STATS + "/game?" + query);
        check(page?.total === 1 && Array.isArray(page.data) && page.data.length === 1 &&
          String(page.data[0]?.id) === id);
        return page.data[0];
      }));
    }
    return rows;
  }

  async function completedStats(games, scheduledIds) {
    return cached("stats:" + games.map(completedIdentity).join(","), 5 * MINUTE, async () => {
      const [summary, realtime, scoring, penalties, penaltyShots] = await Promise.all(
        ["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"].map(name =>
          readNhlGameReports({ resource: "skater/" + name, games, json, scheduledIds })));
      const shotGames = new Set(penaltyShots.filter(row => row.penaltyShotsGoals > 0).map(row => String(row.gameId)));
      const penaltyShotLandings = [];
      for (const id of shotGames) {
        const game = games.find(row => row.id === id);
        check(game);
        const landing = await json(WEB + "/gamecenter/" + id + "/landing");
        check(String(landing?.id) === id && String(landing.season) === game.season && landing.gameType === game.gameType);
        penaltyShotLandings.push(landing);
      }
      const categories = normalizeExpandedReports({ summary, realtime, scoring, penalties, penaltyShots, penaltyShotLandings });
      const result = [];
      const boxes = new Map(await Promise.all(games.map(async game => [game.id,
        finishedBoxPlayers(await json(WEB + "/gamecenter/" + game.id + "/boxscore"), game)])));
      for (const row of summary) {
        const game = games.find(game => game.id === String(row.gameId));
        const playerId = nhlId(row.playerId);
        const box = boxes.get(game?.id);
        const player = box?.get(playerId);
        check(player && player.team === row.teamAbbrev && player.goals === row.goals && player.assists === row.assists &&
          row.points === row.goals + row.assists && ["H", "R"].includes(row.homeRoad) &&
          row.teamAbbrev === (row.homeRoad === "H" ? game.homeTeam : game.awayTeam) &&
          row.opponentTeamAbbrev === (row.homeRoad === "H" ? game.awayTeam : game.homeTeam));
        box.delete(playerId);
        result.push({ playerId, gameId: game.id, stats: categories.get(game.id + ":" + playerId) });
      }
      for (const game of games) {
        const count = summary.filter(row => String(row.gameId) === game.id).length;
        check(count >= 30 && count <= 40);
        // Official boxscores can list a dressed skater with no ice time and no report.
        for (const row of boxes.get(game.id).values()) check(row.toi === "00:00" && row.points === 0);
      }
      return result;
    });
  }

  async function getScores(slate) {
    const { games: current, scheduledIds } = await dayGames(slate.date);
    const byId = new Map(slate.games.map(game => [game.id, game]));
    const frozen = slate.selectionVersion === SLATE_SELECTION_VERSION;
    for (const game of current) if (!frozen || byId.has(game.id)) byId.set(game.id, game);
    const disqualified = new Set(slate.disqualifiedGameIds || []);
    const games = [...byId.values()].filter(game => !game.excluded && (!frozen ||
      (!disqualified.has(game.id) && game.startsAtMs >= slate.eligibleAfterMs)))
      .sort((a, b) => a.id.localeCompare(b.id));
    const present = new Set(current.map(game => game.id));
    const completed = [];
    const activeGames = [];
    let final = true;
    if (games.length) {
      const ids = games.map(game => game.id);
      const gameRows = await gameStates(ids);
      const official = new Map(gameRows.map(row => [String(row.id), row]));
      check(official.size === gameRows.length && official.size === games.length);
      for (const game of games) {
        const row = official.get(game.id);
        check(row && String(row.season) === game.season && row.gameType === game.gameType &&
          String(row.homeTeamId) === game.homeTeamId && String(row.visitingTeamId) === game.awayTeamId);
        const startsAtMs = easternStart(row.easternStartTime);
        if (!present.has(game.id)) {
          // A removed game is only a confirmed non-event if the NHL moved it off the room's date.
          check(vancouverDate(startsAtMs) !== slate.date);
          continue;
        }
        check(startsAtMs === game.startsAtMs);
        activeGames.push(game);
        if (row.gameStateId === 7 && startsAtMs <= nowMs()) completed.push(game);
        else final = false;
      }
    }
    const players = new Map(slate.players.map(player => [player.id, player]));
    const pointsByPlayerId = Object.fromEntries([...players.keys()].map(id => [id, 0]));
    const collectedStats = Object.fromEntries([...players.keys()].map(id => [id, emptyScoringStats()]));
    if (completed.length) {
      for (const { playerId, gameId, stats } of await completedStats(completed, scheduledIds)) {
        const player = players.get(playerId);
        if (player && (!frozen || player.gameIds?.includes(gameId))) {
          pointsByPlayerId[playerId] += calculateExpandedScore(stats, player.position === "D" ? "D" : "F").fantasyPointsHundredths;
          addScoringStats(collectedStats[playerId], stats);
        }
      }
    }
    const playerStatsById = Object.fromEntries([...players.values()].map(player => {
      const playsFor = game => (game.homeTeam === player.team || game.awayTeam === player.team) &&
        (!frozen || player.gameIds?.includes(game.id));
      const gamesExpected = activeGames.filter(playsFor).length;
      const gamesCollected = completed.filter(playsFor).length;
      const collectedGameIds = completed.filter(playsFor).map(game => game.id).sort();
      const statsStatus = gamesCollected === gamesExpected ? "collected" : gamesCollected ? "partial" : "pending";
      return [player.id, { scoringStats: statsStatus === "pending" ? null : collectedStats[player.id],
        statsStatus, gamesCollected, gamesExpected, collectedGameIds }];
    }));
    // Publish whole-game evidence only after every required report, boxscore and
    // score calculation succeeds. A failed page must publish no partial proof.
    const checkedAtMs = nowMs();
    for (const game of completed) {
      const key = completedIdentity(game);
      collectedGames.delete(key);
      collectedGames.set(key, { ...Object.fromEntries(completedIdentityFields.map(field => [field, game[field]])), checkedAtMs });
    }
    while (collectedGames.size > 256) collectedGames.delete(collectedGames.keys().next().value);
    return { final, pointsByPlayerId, playerStatsById, voided: final && completed.length === 0 };
  }
  const orderPlayerPool = createDailyPoolRanker({ json, cached, getSchedule, statsBase: STATS, webBase: WEB });
  function readSchedule(date) {
    const recent = recentSchedules.get(date);
    return recent ? { date, games: recent.games.map(game => ({ ...game })) } : null;
  }
  function readCollectedGame(game) {
    const proof = game && collectedGames.get(completedIdentity(game));
    return proof ? { ...proof } : null;
  }
  return Object.freeze({ getSchedule, readSchedule, readCollectedGame, getSlate, getScores, orderPlayerPool });
}

module.exports = { createHundoDailyFeed };
