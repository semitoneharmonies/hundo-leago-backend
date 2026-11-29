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

function pickWinnerComment() {
  return WINNER_COMMENTS[randomInt(WINNER_COMMENTS.length)];
}

function winnerComment(room, winner) {
  if (typeof winner.comment === "string" && winner.comment.trim()) return winner.comment;
  // Legacy completed rooms get a consistent display without backfilling stored results.
  const seed = createHash("sha256").update(JSON.stringify([room.id, winner.id])).digest().readUInt32BE(0);
  return WINNER_COMMENTS[seed % WINNER_COMMENTS.length];
}

module.exports = { WINNER_COMMENTS, pickWinnerComment, winnerComment };
