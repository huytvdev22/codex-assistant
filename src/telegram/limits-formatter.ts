import type { GatewayLimitEntry, GatewayLimitWindow } from "../gateway/gateway-health-watcher.js";
import { escapeTelegramHtml } from "./telegram-api-client.js";

const HO_CHI_MINH_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Ho_Chi_Minh",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const BUCKET_LABEL_MAP: Record<string, string> = {
  "5h": "Khung 5 giờ",
  "5hr": "Khung 5 giờ",
  "5-hour": "Khung 5 giờ",
  "5 hour": "Khung 5 giờ",
  "5 hours": "Khung 5 giờ",
  "5h limit": "Khung 5 giờ",
  "5-hour limit": "Khung 5 giờ",
  "5 hour limit": "Khung 5 giờ",
  "5h window": "Khung 5 giờ",
  session: "Khung 5 giờ",
  "7d": "Khung 7 ngày",
  "7-day": "Khung 7 ngày",
  "7 day": "Khung 7 ngày",
  "7 days": "Khung 7 ngày",
  "7d limit": "Khung 7 ngày",
  "7d window": "Khung 7 ngày",
  weekly: "Khung 7 ngày",
  "weekly limit": "Khung 7 ngày",
  week: "Khung 7 ngày",
  "1w": "Khung 7 ngày",
  "24h": "Khung 24 giờ",
  "1d": "Khung 24 giờ",
  "1-day": "Khung 24 giờ",
  "24h limit": "Khung 24 giờ",
  daily: "Khung 24 giờ",
  "daily limit": "Khung 24 giờ",
  day: "Khung 24 giờ",
  "1h": "Khung 1 giờ",
  "1hr": "Khung 1 giờ",
  "1-hour": "Khung 1 giờ",
  hourly: "Khung 1 giờ",
  "hourly limit": "Khung 1 giờ",
  hour: "Khung 1 giờ",
  "30d": "Khung tháng",
  monthly: "Khung tháng",
  "monthly limit": "Khung tháng",
  month: "Khung tháng",
  primary: "Hạn mức chính",
  secondary: "Hạn mức phụ",
};

function isValidPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

/**
 * Chuẩn hóa phần trăm đã sử dụng từ bucket/window, suy ra từ remainingPercent khi hợp lệ,
 * và giữ nguyên null nếu không có dữ liệu số hợp lệ.
 */
export function resolveWindowUsedPercent(window: GatewayLimitWindow): number | null {
  if (isValidPercent(window.usedPercent)) return window.usedPercent;
  if (isValidPercent(window.percentUsed)) return window.percentUsed;
  if (isValidPercent(window.remainingPercent)) return 100 - window.remainingPercent;
  return null;
}

function translateBaseBucketLabel(trimmed: string): string {
  const mapped = BUCKET_LABEL_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;

  const hourMatch = trimmed.match(/^(\d+)\s*-?\s*hours?\s+limit$/i);
  if (hourMatch) {
    return `Khung ${hourMatch[1]} giờ`;
  }

  const dayMatch = trimmed.match(/^(\d+)\s*-?\s*days?\s+limit$/i);
  if (dayMatch) {
    return `Khung ${dayMatch[1]} ngày`;
  }

  return trimmed;
}

/**
 * Chuẩn hóa nhãn bucket/window phổ biến sang tiếng Việt, giữ nguyên phạm vi Code Review và tên model riêng.
 */
export function normalizeLimitBucketLabel(label?: string | null): string {
  const trimmed = String(label || "").trim();
  if (!trimmed) return "Hạn mức";

  const codeReviewMatch = trimmed.match(/^code review\s*[·•-]\s*(.+)$/i);
  if (codeReviewMatch) {
    const inner = translateBaseBucketLabel(codeReviewMatch[1].trim());
    return `Code Review · ${inner}`;
  }

  return translateBaseBucketLabel(trimmed);
}

/**
 * Định dạng thời điểm reset: ưu tiên `resetAt` theo giờ 24h `Asia/Ho_Chi_Minh`,
 * fallback về `resetText` nếu `resetAt` thiếu hoặc không hợp lệ.
 */
export function formatLimitResetTime(
  resetAt?: string | number | null,
  resetText?: string | null,
): string | null {
  if (resetAt !== null && resetAt !== undefined && String(resetAt).trim() !== "") {
    let date: Date | null = null;
    if (typeof resetAt === "number" && Number.isFinite(resetAt)) {
      const ms = resetAt > 0 && resetAt < 1e12 ? resetAt * 1000 : resetAt;
      date = new Date(ms);
    } else if (typeof resetAt === "string") {
      const raw = resetAt.trim();
      if (/^\d+(\.\d+)?$/.test(raw)) {
        const num = Number(raw);
        if (Number.isFinite(num)) {
          const ms = num > 0 && num < 1e12 ? num * 1000 : num;
          date = new Date(ms);
        }
      } else {
        date = new Date(raw);
      }
    }

    if (date && !Number.isNaN(date.getTime())) {
      const parts = HO_CHI_MINH_FORMATTER.formatToParts(date);
      const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
        parts.find((p) => p.type === type)?.value ?? "";
      const hour = getPart("hour");
      const minute = getPart("minute");
      const day = getPart("day");
      const month = getPart("month");
      if (hour && minute && day && month) {
        return `${hour}:${minute} ${day}/${month}`;
      }
    }
  }

  if (typeof resetText === "string" && resetText.trim()) {
    return resetText.trim();
  }
  return null;
}

/**
 * Phân biệt entry không hỗ trợ đo quota trực tiếp đang ở trạng thái cooldown thụ động (`exhausted`).
 * Các provider được hỗ trợ (ChatGPT/Gemini) có status `exhausted` là hết quota bình thường, không phải cooldown thụ động.
 */
export function isPassiveExhaustedEntry(entry: GatewayLimitEntry): boolean {
  const statusLower = String(entry.status || "").trim().toLowerCase();
  return entry.support === "unsupported" && statusLower === "exhausted";
}

function isCreditsBucket(window: GatewayLimitWindow): boolean {
  const idLower = String(window.id || "").trim().toLowerCase();
  const labelLower = String(window.label || "").trim().toLowerCase();
  return idLower === "credits" || labelLower === "credits";
}

function formatCreditsBucketLine(window: GatewayLimitWindow): string | null {
  const parts: string[] = [];
  const remaining = typeof window.remainingText === "string" ? window.remainingText.trim() : "";
  const used = typeof window.usedText === "string" ? window.usedText.trim() : "";
  const reset = typeof window.resetText === "string" ? window.resetText.trim() : "";

  if (remaining) {
    if (/^unlimited(?:\s+credits)?$/i.test(remaining)) {
      parts.push("Không giới hạn");
    } else {
      const remMatch = remaining.match(/^(.+?)\s+credits?\s+remaining$/i);
      if (remMatch) {
        parts.push(`${escapeTelegramHtml(remMatch[1].trim())} credits còn lại`);
      } else {
        parts.push(escapeTelegramHtml(remaining));
      }
    }
  } else if (used) {
    parts.push(escapeTelegramHtml(used));
  }

  if (reset) {
    const passMatch = reset.match(/^(\d+)\s+reset\s+pass(?:es)?\s+available$/i);
    if (passMatch) {
      parts.push(`${passMatch[1]} reset pass khả dụng`);
    } else {
      parts.push(escapeTelegramHtml(reset));
    }
  }

  if (parts.length === 0) return null;
  return `  💳 Credits: ${parts.join(" · ")}`;
}

function formatCreditsLine(credits: GatewayLimitEntry["credits"]): string | null {
  if (credits === null || credits === undefined) return null;
  if (typeof credits === "string") {
    const trimmed = credits.trim();
    return trimmed ? `  💳 Credits: ${escapeTelegramHtml(trimmed)}` : null;
  }
  if (typeof credits === "number") {
    return Number.isFinite(credits) ? `  💳 Credits: ${credits}` : null;
  }
  if (typeof credits === "object") {
    if (credits.unlimited === true) {
      return "  💳 Credits: Không giới hạn";
    }
    const unit =
      typeof credits.unit === "string" && credits.unit.trim()
        ? ` ${escapeTelegramHtml(credits.unit.trim())}`
        : "";
    if (
      credits.balance !== null &&
      credits.balance !== undefined &&
      String(credits.balance).trim() !== ""
    ) {
      return `  💳 Credits: ${escapeTelegramHtml(String(credits.balance).trim())}${unit}`;
    }
    if (
      credits.remaining !== null &&
      credits.remaining !== undefined &&
      String(credits.remaining).trim() !== ""
    ) {
      return `  💳 Credits còn lại: ${escapeTelegramHtml(String(credits.remaining).trim())}${unit}`;
    }
    if (credits.hasCredits === true) {
      return "  💳 Credits: Có";
    }
  }
  return null;
}

function formatStatusIssueLine(status: string): string {
  if (status === "signed_out") {
    return "  ⚠️ Chưa đăng nhập (<code>signed_out</code>)";
  }
  if (status === "challenge") {
    return "  ⚠️ Cần xác minh (<code>challenge</code>)";
  }
  return `  ⚠️ Lỗi kiểm tra (<code>${escapeTelegramHtml(status)}</code>)`;
}

/**
 * Định dạng toàn bộ danh sách quota từ Gateway thành HTML cho lệnh Telegram `/limits`.
 */
export function formatLimitsHtml(entries: GatewayLimitEntry[], warnThreshold: number): string {
  const lines = ["📈 <b>Quota tài khoản AI Web</b>"];

  for (const entry of entries) {
    const passiveExhausted = isPassiveExhaustedEntry(entry);
    const creditBuckets = entry.windows.filter((w) => isCreditsBucket(w));
    const quotaWindows = entry.windows.filter((w) => !isCreditsBucket(w));

    const numericPercents = passiveExhausted
      ? []
      : quotaWindows
          .map((w) => resolveWindowUsedPercent(w))
          .filter((v): v is number => v !== null);
    const maxUsedPct =
      numericPercents.length > 0 ? Math.round(Math.max(...numericPercents)) : null;

    const isStatusIssue =
      entry.status === "signed_out" || entry.status === "challenge" || entry.status === "error";
    const warnMark =
      isStatusIssue || (maxUsedPct !== null && maxUsedPct >= warnThreshold) ? " ⚠️" : "";
    const activeBadge = entry.isActive ? " 🟢" : "";
    const planBadge = entry.planName ? ` · <i>${escapeTelegramHtml(entry.planName)}</i>` : "";

    lines.push(
      `• <b>${escapeTelegramHtml(entry.providerId)}</b> (${escapeTelegramHtml(entry.profileName)}${planBadge})${activeBadge}${warnMark}`,
    );

    if (isStatusIssue) {
      lines.push(formatStatusIssueLine(entry.status));
    }

    const creditLines = creditBuckets
      .map((w) => formatCreditsBucketLine(w))
      .filter((line): line is string => line !== null);

    if (quotaWindows.length > 0) {
      if (passiveExhausted) {
        lines.push("  ⏳ Tạm hết lượt theo model (ghi nhận thụ động)");
      }
      for (const w of quotaWindows) {
        const label = escapeTelegramHtml(normalizeLimitBucketLabel(w.label));
        const usedPct = resolveWindowUsedPercent(w);
        const reset = formatLimitResetTime(w.resetAt, w.resetText);
        const resetSuffix = reset ? ` · đặt lại: ${escapeTelegramHtml(reset)}` : "";

        if (passiveExhausted) {
          lines.push(`  ▸ ${label}: đang cooldown${resetSuffix}`);
        } else if (usedPct !== null) {
          lines.push(`  ▸ ${label}: đã dùng <b>${Math.round(usedPct)}%</b>${resetSuffix}`);
        } else {
          lines.push(`  ▸ ${label}: chưa rõ mức dùng${resetSuffix}`);
        }
      }
    } else if (passiveExhausted) {
      lines.push("  ⏳ Tạm hết lượt theo model (ghi nhận thụ động)");
      if (entry.rawSummary && entry.rawSummary.trim()) {
        lines.push(`  ${escapeTelegramHtml(entry.rawSummary.trim())}`);
      }
    } else if (entry.support === "unsupported") {
      lines.push("  ℹ️ Không hỗ trợ đo quota trực tiếp");
    } else if (!isStatusIssue && creditLines.length === 0) {
      if (entry.rawSummary && entry.rawSummary.trim()) {
        lines.push(`  ${escapeTelegramHtml(entry.rawSummary.trim())}`);
      } else {
        lines.push(`  <code>${escapeTelegramHtml(entry.status || "unknown")}</code> · chưa rõ quota`);
      }
    }

    if (creditLines.length > 0) {
      lines.push(...creditLines);
    } else {
      const legacyCreditsLine = formatCreditsLine(entry.credits);
      if (legacyCreditsLine) {
        lines.push(legacyCreditsLine);
      }
    }
  }

  return lines.join("\n");
}
