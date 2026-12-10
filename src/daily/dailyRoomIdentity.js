"use strict";

const { randomInt } = require("node:crypto");
const { VANCOUVER_TIME_ZONE, createCivilDateTimeFormat } = require("../domain/time/vancouverTime");
const ROOM_COLOURS = Object.freeze(["blue", "green", "red", "silver", "pink", "teal", "yellow", "dark-purple", "orange", "ice-blue", "copper", "lime"]);
const RAPID_ROOM_EMOJIS = Object.freeze(["🐇", "🏎️", "🏍️", "🚀", "⚡", "💨", "🚄", "✈️"]);
const CLASSIC_ROOM_EMOJIS = Object.freeze((
  "🍇 🍈 🍉 🍊 🍋 🍋‍🟩 🍌 🍍 🥭 🍎 🍏 🍐 🍑 🍒 🍓 🫐 🥝 🍅 🫒 🥥 " +
  "🥑 🍆 🥔 🥕 🌽 🌶️ 🫑 🥒 🥬 🥦 🧄 🧅 🥜 🫘 🌰 🫚 🫛 🍄‍🟫 🫜 " +
  "🍞 🥐 🥖 🫓 🥨 🥯 🥞 🧇 🧀 🍖 🍗 🥩 🥓 🍔 🍟 🍕 🌭 🥪 🌮 🌯 🫔 🥙 🧆 🥚 🍳 🥘 🍲 🫕 🥣 🥗 🍿 🧈 🧂 🥫 " +
  "🍱 🍘 🍙 🍚 🍛 🍜 🍝 🍠 🍢 🍣 🍤 🍥 🥮 🍡 🥟 🥠 🥡 " +
  "🍦 🍧 🍨 🍩 🍪 🎂 🍰 🧁 🥧 🍫 🍬 🍭 🍮 🍯 " +
  "🍼 🥛 ☕ 🫖 🍵 🍶 🍾 🍷 🍸 🍹 🍺 🍻 🥂 🥃 🫗 🥤 🧋 🧃 🧉 🧊"
).split(" "));
const weekdayFormatter = createCivilDateTimeFormat("en-CA", { weekday: "long", timeZone: VANCOUVER_TIME_ZONE });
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
function defaultRoomName(username, number, format, previewName = "", auctionAt) {
  const preview = typeof previewName === "string" ? previewName.trimEnd() : "";
  const emojis = format === "rapid" ? RAPID_ROOM_EMOJIS : CLASSIC_ROOM_EMOJIS;
  const emoji = emojis.find(value => preview.endsWith(" " + value)) || emojis[randomInt(emojis.length)];
  const auctionMs = typeof auctionAt === "number" || typeof auctionAt === "string" ? new Date(auctionAt).getTime() : NaN;
  const weekday = format !== "rapid" && Number.isFinite(auctionMs) ? weekdayFormatter.format(auctionMs) + " " : "";
  const suffix = "'s " + weekday + (number > 1 ? ordinal(number) + " " : "") + "Room " + emoji;
  return username.slice(0, Math.max(1, 60 - suffix.length)) + suffix;
}
module.exports = { ROOM_COLOURS, RAPID_ROOM_EMOJIS, CLASSIC_ROOM_EMOJIS, roomColour, defaultRoomName };
