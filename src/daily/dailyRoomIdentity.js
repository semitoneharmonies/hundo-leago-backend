"use strict";

const ROOM_COLOURS = Object.freeze(["blue", "green", "red", "silver", "pink", "teal", "yellow", "dark-purple", "orange", "ice-blue", "copper", "lime"]);
function roomColour(room) {
  if (ROOM_COLOURS.includes(room.outlineColour)) return room.outlineColour;
  // Legacy rooms have no saved colour. Keep their original ID-seeded palette,
  // now independent of whichever other rooms happen to be on the same screen.
  let hash = 2166136261;
  for (const character of room.id) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return ROOM_COLOURS[(hash >>> 0) % 8];
}
function ordinal(value) {
  const final = value % 100;
  return String(value) + (final >= 11 && final <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[value % 10] || "th"));
}
function defaultRoomName(username, number, format) {
  const suffix = "'s " + (number > 1 ? ordinal(number) + " " : "") + "Room " + (format === "rapid" ? "⚡" : "☕");
  return username.slice(0, Math.max(1, 60 - suffix.length)) + suffix;
}
module.exports = { ROOM_COLOURS, roomColour, defaultRoomName };
