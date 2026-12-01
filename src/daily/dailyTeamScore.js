"use strict";

const CAP_SAVINGS_VERSION = "cap-savings-v1";
const CLASSIC_VERSION = "classic-v1";
const DAILY_CAP = 100;

function validateCapSavingsBonus(value) {
  if (value !== undefined && typeof value !== "boolean") {
    throw Object.assign(new Error("Choose whether to use the cap savings bonus."),
      { status: 400, code: "DAILY_CAP_BONUS_INVALID" });
  }
  return value;
}

function capBonusRatePercent(room) {
  if (room.scoringVersion !== CAP_SAVINGS_VERSION) return 0;
  if (Number.isSafeInteger(room.capBonusBasisPoints)) return room.capBonusBasisPoints / 100;
  // Room DTOs are also used by the read-only live score projection.
  return room.capBonusRatePercent ?? 0.25;
}

function capBonusBasisPoints(value, enabled) {
  validateCapSavingsBonus(enabled);
  if (value === undefined) return enabled === false ? 0 : 25;
  const units = typeof value === "number" ? Math.round(value * 100) : NaN;
  if (!Number.isSafeInteger(units) || units < 0 || units > 50 || units % 5 !== 0 ||
      Math.abs(value - units / 100) > Number.EPSILON ||
      (enabled !== undefined && enabled !== (units > 0))) {
    throw Object.assign(new Error("Choose a cap bonus from 0% to 0.5% in 0.05% steps."), { status: 400, code: "DAILY_CAP_BONUS_INVALID" });
  }
  return units;
}

function dailyTeamScore(room, hockeyPointsHundredths, spent) {
  if (!Number.isSafeInteger(hockeyPointsHundredths) || !Number.isSafeInteger(spent) || spent < 0 || spent > DAILY_CAP) {
    throw new TypeError("Daily team score requires valid points and signed salary.");
  }
  const saved = DAILY_CAP - spent;
  const rate = capBonusRatePercent(room);
  // Integer basis points keep every offered rate exact. Round the aggregate half up to
  // one hundredth; never round each player's contribution separately.
  const bonusHundredths = rate && hockeyPointsHundredths > 0
    ? Number((BigInt(hockeyPointsHundredths) * BigInt(saved) * BigInt(Math.round(rate * 100)) + 5000n) / 10000n) : 0;
  const total = hockeyPointsHundredths + bonusHundredths;
  if (!Number.isSafeInteger(total)) throw new TypeError("Daily team score is outside the supported range.");
  return { hockeyPoints: hockeyPointsHundredths / 100, capBonusPercent: saved * Math.round(rate * 100) / 100,
    capBonusPoints: bonusHundredths / 100, points: total / 100 };
}

module.exports = { CAP_SAVINGS_VERSION, CLASSIC_VERSION, capBonusRatePercent, capBonusBasisPoints, dailyTeamScore, validateCapSavingsBonus };
