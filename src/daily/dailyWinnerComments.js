"use strict";

const { createHash, randomInt } = require("node:crypto");

// Four original lines and the 37 suggestions Graem retained on 29 November 2026.
const WINNER_COMMENTS = Object.freeze([
  "As if their ego needed another boost.",
  "Calm the fuck down, you’re not that special.",
  "Don’t spend all your winnings on hookers and blow. Or do, Hundo doesn’t care.",
  "Congratu-fucking-lations.",
  "Your players did the work. Take all the credit.",
  "Congratulations. We’ve alerted absolutely fucking nobody.",
  "Statistically, this had to happen eventually.",
  "Great. Now the rest of us have to hear about it.",
  "Put it on your résumé.",
  "Not saying it was luck. Just refusing to say it wasn’t.",
  "Please keep your acceptance speech inside your fucking head.",
  "Somewhere, a better manager is having a very annoying evening.",
  "Against our better judgment, congratulations.",
  "The group chat was almost peaceful.",
  "One win closer to becoming completely unbearable.",
  "Enjoy this before we all agree it didn’t count.",
  "Your reward is permission to mention this exactly once.",
  "Well, this is going to make you difficult to be around.",
  "Please allow three to five business days for anyone to give a shit.",
  "Don’t worry. We’ll all pretend this was strategy.",
  "Finally, something your imaginary scouting department can put on the wall.",
  "Try celebrating without making it everyone else’s problem.",
  "A historic day for doing the bare minimum and taking maximum credit.",
  "We checked the scores twice. Unfortunately, it’s legitimate.",
  "Please screenshot this. We’re not explaining it to your friends.",
  "The talent was questionable. The timing was excellent.",
  "You’ve earned our respect. It expires at midnight.",
  "Go on, refresh the page. You still won.",
  "We’d call you a natural, but we’ve seen your other lineups.",
  "Please don’t start a fucking podcast.",
  "Take a bow. Preferably somewhere else.",
  "We’re happy for you in the loosest possible sense.",
  "No, this doesn’t qualify you to run an NHL team.",
  "The doubters have requested a recount.",
  "Your family still doesn’t understand what this is.",
  "Somebody check whether their account was hacked.",
  "We regret to inform everyone else that this counts.",
  "You can stop pretending you weren’t checking every thirty seconds.",
  "Don’t get comfortable. We’ve already started rooting against you.",
  "Try to remember us when you’re still exactly as famous tomorrow.",
  "Be proud. Quietly, if possible.",
]);

function winnerComment(room, winner) {
  if (typeof winner.comment === "string" && winner.comment.trim()) return winner.comment;
  // Legacy completed rooms get a consistent display without backfilling stored results.
  const seed = createHash("sha256").update(JSON.stringify([room.id, winner.id])).digest().readUInt32BE(0);
  return WINNER_COMMENTS[seed % WINNER_COMMENTS.length];
}

const key = (room, winner) => JSON.stringify([room.id, winner.id]);
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function firstDraw(room) {
  const cycle = room.winnerCommentCycle;
  return cycle?.version === 1 && Number.isSafeInteger(cycle.firstDraw) && cycle.firstDraw > 0
    ? cycle.firstDraw : null;
}

// Rebuild from durable assignments on every read/finalization. No process-local bag
// can get ahead of a rolled-back result or another connection's committed draw.
function createWinnerCommentCycle(rooms, { randomIndex = randomInt } = {}) {
  const ordered = rooms.filter(room => room.winners?.length).slice().sort((a, b) => {
    const left = firstDraw(a), right = firstDraw(b);
    if (left !== null || right !== null) {
      if (left === null) return -1;
      if (right === null) return 1;
      return left - right || compareText(a.id, b.id);
    }
    const time = room => Number.isSafeInteger(room.finishedAt) ? room.finishedAt : 0;
    return time(a) - time(b) || compareText(a.date || "", b.date || "") || compareText(a.id, b.id);
  });
  const comments = new Map();
  let remaining = [...WINNER_COMMENTS], previous = null, nextDraw = 1;
  const custom = winner => typeof winner.comment === "string" && winner.comment.trim() && !WINNER_COMMENTS.includes(winner.comment);
  function take(room, winner, tiedComments, random, reserved = new Set()) {
    // Preserve historical custom copy without using one of the 41 catalog cards.
    if (!random && custom(winner)) {
      comments.set(key(room, winner), winner.comment); previous = winner.comment; nextDraw++;
      return winner.comment;
    }
    if (remaining.length === 0) remaining = [...WINNER_COMMENTS];
    let choices = remaining.length > 1 ? remaining.filter(comment => comment !== previous) : remaining;
    const untied = choices.filter(comment => !tiedComments.has(comment));
    if (untied.length) choices = untied;
    let comment;
    if (random) comment = choices[randomIndex(choices.length)];
    else if (choices.includes(winner.comment)) comment = winner.comment;
    else {
      const unreserved = choices.filter(value => !reserved.has(value));
      if (unreserved.length) choices = unreserved;
      // Rank candidates separately so adding later unused assignments cannot shift
      // a legacy fallback merely by changing an array index.
      const rank = value => createHash("sha256").update(JSON.stringify([room.id, winner.id, value])).digest("hex");
      comment = choices.reduce((best, value) => rank(value) < rank(best) ? value : best);
    }
    remaining.splice(remaining.indexOf(comment), 1);
    previous = comment; tiedComments.add(comment); nextDraw++;
    comments.set(key(room, winner), comment);
    return comment;
  }
  const entries = ordered.flatMap(room => room.winners.map((winner, index) => ({ room, winner, index })));
  let tiedComments;
  for (let index = 0; index < entries.length; index++) {
    const { room, winner, index: winnerIndex } = entries[index];
    if (winnerIndex === 0) {
      tiedComments = new Set();
      if (firstDraw(room) !== null) nextDraw = Math.max(nextDraw, firstDraw(room));
    }
    // Missing legacy text must not take a unique saved line later in this cycle.
    const reserved = new Set();
    let slots = (remaining.length || WINNER_COMMENTS.length) - 1;
    for (let future = index + 1; future < entries.length && slots > 0; future++) {
      if (custom(entries[future].winner)) continue;
      reserved.add(entries[future].winner.comment); slots--;
    }
    take(room, winner, tiedComments, false, reserved);
  }
  return {
    project(room) {
      if (!room.winners?.length) return room;
      return { ...room, winners: room.winners.map(winner => ({ ...winner,
        comment: comments.get(key(room, winner)) ?? winnerComment(room, winner) })) };
    },
    assign(room) {
      const start = nextDraw, tiedComments = new Set();
      return { winners: room.winners.map(winner => ({ ...winner, comment: take(room, winner, tiedComments, true) })),
        winnerCommentCycle: { version: 1, firstDraw: start } };
    },
  };
}

module.exports = { WINNER_COMMENTS, winnerComment, createWinnerCommentCycle };
