import test from "node:test";
import assert from "node:assert/strict";
import { GatewayHealthWatcher } from "../../dist/gateway/gateway-health-watcher.js";
import {
  buildLimitsReplyMarkup,
  formatLimitResetTime,
  formatLimitsDashboard,
  formatLimitsHtml,
  formatQuotaPercent,
  isPassiveExhaustedEntry,
  isWarningLimitEntry,
  normalizeLimitBucketLabel,
  renderQuotaProgressBar,
  resolveLimitsProviderGroup,
  resolveWindowUsedPercent,
} from "../../dist/telegram/limits-formatter.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

function createWatcher(fetchImpl, onAlert = () => {}) {
  const settingsStore = {
    getInternal: () => ({
      gateway: {
        baseUrl: "http://127.0.0.1:4321",
        limitWarnThresholdPercent: 80,
        healthPollIntervalSec: 30,
      },
    }),
  };
  const auditLogs = [];
  const auditStore = {
    log: (entry) => auditLogs.push(entry),
  };
  return {
    watcher: new GatewayHealthWatcher(settingsStore, auditStore, onAlert, fetchImpl),
    auditLogs,
  };
}

function assertBalancedTelegramHtml(html) {
  for (const tag of ["b", "i", "code"]) {
    const openCount = (html.match(new RegExp(`<${tag}>`, "g")) || []).length;
    const closeCount = (html.match(new RegExp(`</${tag}>`, "g")) || []).length;
    assert.equal(openCount, closeCount, `Unbalanced <${tag}> tags in HTML`);
  }
}

test("GatewayHealthWatcher.fetchLimits preserves bucket fields, credits bucket, unsupported entries, resetAt, remainingPercent and unknown null", async () => {
  const payload = {
    data: [
      {
        providerId: "chatgpt",
        profileId: "main",
        profileName: "Main",
        status: "ok",
        isActive: true,
        planName: "Plus",
        buckets: [
          {
            id: "5h",
            label: "5-hour limit",
            percentUsed: 25,
            usedText: "25% used",
            remainingText: "75% remaining",
            resetAt: "2026-11-28T09:00:00.000Z",
            resetText: null,
            severity: "ok",
          },
          {
            id: "weekly",
            label: "Weekly limit",
            percentUsed: 82,
            usedText: "82% used",
            remainingText: "18% remaining",
            resetAt: null,
            resetText: "Thứ 2",
            severity: "warning",
          },
          {
            id: "credits",
            label: "Credits",
            percentUsed: null,
            usedText: null,
            remainingText: "12.50 credits remaining",
            resetAt: null,
            resetText: "2 reset pass available",
            severity: "ok",
          },
        ],
      },
      {
        providerId: "aistudio",
        profileId: "acc-1",
        profileName: "Work AI Studio",
        status: "exhausted",
        support: "unsupported",
        isActive: true,
        buckets: [
          {
            id: "gemini-2.5-pro",
            label: "gemini-2.5-pro",
            percentUsed: 100,
            usedText: null,
            remainingText: "0 remaining",
            resetAt: "2026-11-28T11:30:00.000Z",
            resetText: "11:30 UTC",
            severity: "exhausted",
          },
        ],
      },
      {
        providerId: "aistudio",
        profileId: "acc-2",
        profileName: "Personal AI Studio",
        status: "ok",
        support: "unsupported",
        buckets: [],
      },
      {
        providerId: "claude",
        profileId: "legacy",
        profileName: "Legacy Claude",
        status: "ok",
        windows: [{ label: "5-hour", usedPercent: 45, remainingPercent: 55 }],
      },
    ],
  };

  const { watcher } = createWatcher(async () => new Response(JSON.stringify(payload), { status: 200 }));
  const res = await watcher.fetchLimits();

  assert.equal(res.ok, true);
  assert.equal(res.entries.length, 4);

  const chatgpt = res.entries[0];
  assert.equal(chatgpt.maxUsedPercent, 82);
  assert.equal(chatgpt.windows[0].id, "5h");
  assert.equal(chatgpt.windows[0].usedPercent, 25);
  assert.equal(chatgpt.windows[0].percentUsed, 25);
  assert.equal(chatgpt.windows[0].usedText, "25% used");
  assert.equal(chatgpt.windows[0].remainingText, "75% remaining");
  assert.equal(chatgpt.windows[0].severity, "ok");
  assert.equal(chatgpt.windows[0].resetAt, "2026-11-28T09:00:00.000Z");
  assert.equal(chatgpt.windows[2].id, "credits");
  assert.equal(chatgpt.windows[2].percentUsed, null);
  assert.equal(chatgpt.windows[2].remainingText, "12.50 credits remaining");
  assert.equal(chatgpt.windows[2].resetText, "2 reset pass available");

  const aiCooldown = res.entries[1];
  assert.equal(aiCooldown.support, "unsupported");
  assert.equal(aiCooldown.windows[0].percentUsed, 100);
  assert.equal(aiCooldown.windows[0].remainingText, "0 remaining");
  assert.equal(aiCooldown.windows[0].severity, "exhausted");
  assert.equal(aiCooldown.maxUsedPercent, 0);

  const legacy = res.entries[3];
  assert.equal(legacy.windows[0].usedPercent, 45);
  assert.equal(legacy.maxUsedPercent, 45);
});

test("GatewayHealthWatcher.pollOnce preserves health warning semantics and ignores unknown/null percentages", async () => {
  const alerts = [];
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/healthz")) {
      return new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        data: [
          {
            providerId: "aistudio",
            profileId: "acc-1",
            profileName: "Cooldown AI Studio",
            status: "exhausted",
            support: "unsupported",
            buckets: [
              {
                id: "gemini-2.5-pro",
                label: "gemini-2.5-pro",
                percentUsed: 100,
                remainingText: "0 remaining",
                severity: "exhausted",
                resetAt: "2026-11-28T11:30:00.000Z",
              },
            ],
          },
          {
            providerId: "aistudio",
            profileId: "acc-2",
            profileName: "Signed Out AI Studio",
            status: "signed_out",
            support: "unsupported",
            buckets: [],
          },
          {
            providerId: "chatgpt",
            profileId: "main",
            profileName: "Main",
            status: "ok",
            buckets: [{ label: "5h", remainingPercent: 15 }],
          },
        ],
      }),
      { status: 200 },
    );
  };

  const { watcher } = createWatcher(fetchImpl, (title, body) => alerts.push({ title, body }));
  const snap = await watcher.pollOnce();

  assert.equal(snap.online, true);
  assert.deepEqual(snap.profileIssues, [
    {
      providerId: "aistudio",
      profileId: "acc-2",
      profileName: "Signed Out AI Studio",
      status: "signed_out",
    },
  ]);
  assert.deepEqual(snap.limitWarnings, [
    {
      providerId: "chatgpt",
      profileName: "Main",
      usedPercent: 85,
    },
  ]);
  assert.equal(alerts.length, 2);
});

test("formatLimitsHtml renders Quota Dashboard layout, progress bars, credits, Code Review, and passive vs supported exhausted", () => {
  const entries = [
    {
      providerId: "chatgpt",
      profileId: "main",
      profileName: "Main <Admin>",
      status: "ok",
      isActive: true,
      planName: "Plus & Team",
      rawSummary: "5h: 70% remaining, 7d: 20% used",
      maxUsedPercent: 82,
      windows: [
        {
          id: "5h",
          label: "5-hour limit",
          percentUsed: 34,
          resetAt: "2026-11-28T09:00:00.000Z",
        },
        {
          id: "weekly",
          label: "Weekly limit",
          percentUsed: 82,
          resetText: "Thứ 2 <next>",
        },
        {
          id: "cr_5h",
          label: "Code Review · 5-hour limit",
          percentUsed: 0,
        },
        {
          id: "daily",
          label: "daily",
          percentUsed: null,
          resetText: "00:00",
        },
        {
          id: "credits",
          label: "Credits",
          percentUsed: null,
          remainingText: "12.50 credits remaining",
          resetText: "2 reset pass available",
        },
      ],
    },
    {
      providerId: "chatgpt",
      profileId: "pro",
      profileName: "Pro Exhausted",
      status: "exhausted",
      support: "supported",
      maxUsedPercent: 100,
      windows: [
        {
          id: "5h",
          label: "5-hour limit",
          percentUsed: 100,
          remainingText: "0% remaining",
          severity: "exhausted",
          resetAt: "2026-11-28T10:00:00.000Z",
        },
        {
          id: "credits",
          label: "Credits",
          percentUsed: null,
          remainingText: "Unlimited credits",
        },
      ],
    },
    {
      providerId: "aistudio",
      profileId: "acc-1",
      profileName: "Work",
      status: "exhausted",
      support: "unsupported",
      isActive: true,
      maxUsedPercent: 0,
      windows: [
        {
          id: "gemini-2.5-pro",
          label: "gemini-2.5-pro",
          percentUsed: 100,
          remainingText: "0 remaining",
          severity: "exhausted",
          resetAt: "2026-11-28T11:30:00.000Z",
          resetText: "11:30 UTC",
        },
      ],
    },
    {
      providerId: "aistudio",
      profileId: "acc-2",
      profileName: "Personal",
      status: "ok",
      support: "unsupported",
      rawSummary: "Direct quota polling not supported (429 ok)",
      maxUsedPercent: 0,
      windows: [],
    },
    {
      providerId: "aistudio",
      profileId: "acc-3",
      profileName: "Expired",
      status: "signed_out",
      support: "unsupported",
      maxUsedPercent: 0,
      windows: [],
    },
  ];

  const html = formatLimitsHtml(entries, 80, { fetchedAt: "2026-11-28T05:04:00.000Z" });
  assertBalancedTelegramHtml(html);

  // Dashboard header, GMT+7 label (tính theo Asia/Ho_Chi_Minh), % ĐÃ DÙNG, chú giải 🟢 active
  assert.match(html, /AI QUOTA DASHBOARD/);
  assert.match(html, /28\/11 12:04 \(GMT\+7\)/);
  assert.match(html, /ĐÃ DÙNG/);
  assert.match(html, /🟢 Đang hoạt động/);

  // HTML escaping
  assert.match(html, /Main &lt;Admin&gt;/);
  assert.match(html, /Plus &amp; Team/);
  assert.match(html, /Thứ 2 &lt;next&gt;/);

  // Group headers & profile separation by blank line
  assert.match(html, /━━ <b>ChatGPT<\/b> ━━/);
  assert.match(html, /━━ <b>Google AI Studio<\/b> ━━/);
  assert.match(html, /2 reset pass khả dụng\n\n<b>Pro Exhausted<\/b>/);

  // Active & warning markers + credits bucket
  assert.match(html, /<b>Main &lt;Admin&gt;<\/b> · <i>Plus &amp; Team<\/i> 🟢 ⚠️/);
  assert.match(html, /💳 Credits: 12\.50 credits còn lại · 2 reset pass khả dụng/);
  assert.match(html, /💳 Credits: Không giới hạn/);
  assert.doesNotMatch(html, /▸ <b>Credits<\/b>/);
  assert.doesNotMatch(html, /↻ 2 reset pass/);

  // Progress bar Unicode 10 ô (0%, 34%, 82%, 100%) + dd/MM HH:mm reset
  assert.match(html, /▸ <b>Khung 5 giờ<\/b>\n  <code>███░░░░░░░<\/code> <b>34%<\/b> · ↻ 28\/11 16:00/);
  assert.match(html, /▸ <b>Khung 7 ngày<\/b> ⚠️\n  <code>████████░░<\/code> <b>82%<\/b> · ↻ Thứ 2 &lt;next&gt;/);
  assert.match(html, /▸ <b>Code Review · Khung 5 giờ<\/b>\n  <code>░░░░░░░░░░<\/code> <b>0%<\/b>/);
  assert.match(html, /▸ <b>Khung 24 giờ<\/b>\n  ❔ Chưa rõ mức dùng · ↻ 00:00/);

  // Supported ChatGPT exhausted is normal quota exhaustion at 100%
  assert.match(html, /<b>Pro Exhausted<\/b> 🔴/);
  assert.match(html, /▸ <b>Khung 5 giờ<\/b> 🔴 Hết quota\n  <code>██████████<\/code> <b>100%<\/b> · ↻ 28\/11 17:00/);

  // AI Studio passive exhausted cooldown (never invent %)
  assert.match(html, /<b>Work<\/b> 🟢 ⚠️/);
  assert.match(html, /⏳ Tạm hết lượt theo model \(ghi nhận thụ động\)/);
  assert.match(html, /▸ <b>gemini-2\.5-pro<\/b>\n  ⏳ Đang cooldown · ↻ 28\/11 18:30/);

  // AI Studio unsupported direct quota measurement
  assert.match(html, /<b>Personal<\/b>\n  ℹ️ Không hỗ trợ đo quota trực tiếp/);

  // AI Studio signed_out status warning
  assert.match(html, /<b>Expired<\/b> ⚠️\n  ⚠️ Chưa đăng nhập/);

  // Never invent 0% or 100% for unsupported / unknown entries
  const personalBlock = html.match(/<b>Personal<\/b>[\s\S]*?(?=\n\n|$)/)?.[0] ?? "";
  assert.ok(personalBlock);
  assert.doesNotMatch(personalBlock, /\d+%/);

  const workBlock = html.match(/<b>Work<\/b>[\s\S]*?(?=\n\n|$)/)?.[0] ?? "";
  assert.ok(workBlock);
  assert.doesNotMatch(workBlock, /\d+%/);

  const dailyBlock = html.match(/▸ <b>Khung 24 giờ<\/b>[\s\S]*?(?=\n▸ |\n  💳|\n\n|$)/)?.[0] ?? "";
  assert.ok(dailyBlock);
  assert.doesNotMatch(dailyBlock, /\d+%/);
});

test("provider grouping, order, aliases and profile order are preserved", () => {
  const entries = [
    { providerId: "claude", profileId: "c1", profileName: "Claude 1", status: "ok", maxUsedPercent: 10, windows: [] },
    { providerId: "m365-copilot", profileId: "m1", profileName: "M365 First", status: "ok", maxUsedPercent: 10, windows: [] },
    { providerId: "ai-studio", profileId: "a1", profileName: "Studio One", status: "ok", support: "unsupported", maxUsedPercent: 0, windows: [] },
    { providerId: "gemini", profileId: "g1", profileName: "Gemini One", status: "ok", maxUsedPercent: 20, windows: [] },
    { providerId: "chatgpt", profileId: "o1", profileName: "GPT One", status: "ok", maxUsedPercent: 30, windows: [] },
    { providerId: "aistudio", profileId: "a2", profileName: "Studio Two", status: "ok", support: "unsupported", maxUsedPercent: 0, windows: [] },
    { providerId: "chatgpt", profileId: "o2", profileName: "GPT Two", status: "ok", maxUsedPercent: 40, windows: [] },
    { providerId: "m365", profileId: "m2", profileName: "M365 Second", status: "ok", maxUsedPercent: 10, windows: [] },
  ];

  assert.equal(resolveLimitsProviderGroup("ai-studio").key, "aistudio");
  assert.equal(resolveLimitsProviderGroup("aistudio").key, "aistudio");
  assert.equal(resolveLimitsProviderGroup("m365-copilot").key, "m365");
  assert.equal(resolveLimitsProviderGroup("m365").key, "m365");

  const html = formatLimitsHtml(entries, 80, { fetchedAt: "2026-11-28T05:00:00.000Z" });
  const positions = [
    html.indexOf("━━ <b>ChatGPT</b> ━━"),
    html.indexOf("━━ <b>Gemini</b> ━━"),
    html.indexOf("━━ <b>Google AI Studio</b> ━━"),
    html.indexOf("━━ <b>M365 Copilot</b> ━━"),
    html.indexOf("━━ <b>claude</b> ━━"),
  ];
  for (let i = 0; i < positions.length - 1; i++) {
    assert.ok(positions[i] >= 0, `Missing group at index ${i}`);
    assert.ok(positions[i] < positions[i + 1], `Out-of-order group at index ${i}`);
  }

  assert.ok(html.indexOf("GPT One") < html.indexOf("GPT Two"));
  assert.ok(html.indexOf("Studio One") < html.indexOf("Studio Two"));
  assert.ok(html.indexOf("M365 First") < html.indexOf("M365 Second"));
});

test("threshold warning, cooldown, unsupported and filter modes work accurately", () => {
  const entries = [
    {
      providerId: "chatgpt",
      profileId: "ok-low",
      profileName: "Low Usage",
      status: "ok",
      maxUsedPercent: 75,
      windows: [{ id: "5h", label: "5-hour", percentUsed: 75 }],
    },
    {
      providerId: "chatgpt",
      profileId: "warn-80",
      profileName: "Threshold Profile",
      status: "ok",
      maxUsedPercent: 80,
      windows: [{ id: "5h", label: "5-hour", percentUsed: 80 }],
    },
    {
      providerId: "gemini",
      profileId: "gem-cd",
      profileName: "Gemini Cooldown",
      status: "cooldown",
      maxUsedPercent: 0,
      windows: [],
    },
    {
      providerId: "ai-studio",
      profileId: "ais-ok",
      profileName: "AI Studio Normal",
      status: "ok",
      support: "unsupported",
      maxUsedPercent: 0,
      windows: [],
    },
    {
      providerId: "aistudio",
      profileId: "ais-passive",
      profileName: "AI Studio Passive",
      status: "exhausted",
      support: "unsupported",
      maxUsedPercent: 0,
      windows: [{ id: "gemini-2.5-pro", label: "gemini-2.5-pro", percentUsed: 100 }],
    },
    {
      providerId: "m365-copilot",
      profileId: "m365-err",
      profileName: "M365 Challenge",
      status: "challenge",
      maxUsedPercent: 0,
      windows: [],
    },
  ];

  // Respect configurable warnThreshold (75% warns at 70, does not warn at 80)
  assert.equal(isWarningLimitEntry(entries[0], 70), true);
  assert.equal(isWarningLimitEntry(entries[0], 80), false);
  assert.equal(isWarningLimitEntry(entries[1], 80), true);
  assert.equal(isWarningLimitEntry(entries[1], 90), false);
  assert.equal(isWarningLimitEntry(entries[2], 80), true);
  assert.equal(isWarningLimitEntry(entries[3], 80), false);
  assert.equal(isWarningLimitEntry(entries[4], 80), true);
  assert.equal(isWarningLimitEntry(entries[5], 80), true);

  const warnView = formatLimitsDashboard(entries, 80, {
    filter: "warnings",
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.equal(warnView.filteredEntries, 4);
  assert.doesNotMatch(warnView.textHtml, /Low Usage/);
  assert.doesNotMatch(warnView.textHtml, /AI Studio Normal/);
  assert.match(warnView.textHtml, /Threshold Profile/);
  assert.match(warnView.textHtml, /Gemini Cooldown/);
  assert.match(warnView.textHtml, /AI Studio Passive/);
  assert.match(warnView.textHtml, /M365 Challenge/);

  const studioView = formatLimitsDashboard(entries, 80, {
    filter: "aistudio",
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.equal(studioView.filteredEntries, 2);
  assert.match(studioView.textHtml, /AI Studio Normal/);
  assert.match(studioView.textHtml, /AI Studio Passive/);

  const emptyWarnView = formatLimitsDashboard([entries[0], entries[3]], 80, {
    filter: "warnings",
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.equal(emptyWarnView.filteredEntries, 0);
  assert.match(emptyWarnView.textHtml, /Không có tài khoản nào đang cảnh báo/);

  const emptyAllView = formatLimitsDashboard([], 80, {
    filter: "all",
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.equal(emptyAllView.totalEntries, 0);
  assert.match(emptyAllView.textHtml, /Gateway chưa trả về thông tin quota nào/);
});

test("pagination splits safely without breaking HTML tags or losing buckets, and keyboard renders 2 columns with conditional nav", () => {
  const entries = Array.from({ length: 8 }, (_, idx) => ({
    providerId: idx < 4 ? "chatgpt" : "gemini",
    profileId: `p-${idx + 1}`,
    profileName: `Profile ${idx + 1}`,
    status: "ok",
    isActive: idx === 0,
    planName: "Plus",
    maxUsedPercent: 30,
    windows: [
      { id: "5h", label: "5-hour limit", percentUsed: 34, resetAt: "2026-11-28T09:00:00.000Z" },
      { id: "weekly", label: "Weekly limit", percentUsed: 60, resetText: "in 2 hours" },
    ],
  }));

  const p0 = formatLimitsDashboard(entries, 80, {
    filter: "all",
    page: 0,
    maxChars: 750,
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.ok(p0.totalPages >= 2);
  assert.equal(p0.page, 0);

  const allPages = [];
  for (let i = 0; i < p0.totalPages; i++) {
    const res = formatLimitsDashboard(entries, 80, {
      filter: "all",
      page: i,
      maxChars: 750,
      fetchedAt: "2026-11-28T05:00:00.000Z",
    });
    assert.ok(res.textHtml.length <= 750, `Page ${i} exceeded maxChars: ${res.textHtml.length}`);
    assertBalancedTelegramHtml(res.textHtml);
    assert.match(res.textHtml, new RegExp(`Trang ${i + 1}/${p0.totalPages}`));
    allPages.push(res.textHtml);
  }
  const combined = allPages.join("\n");
  for (let idx = 0; idx < 8; idx++) {
    assert.match(combined, new RegExp(`Profile ${idx + 1}`));
  }

  // Single huge profile with many buckets splits safely by bucket
  const hugeProfile = [
    {
      providerId: "chatgpt",
      profileId: "huge",
      profileName: "Huge <Profile>",
      status: "ok",
      maxUsedPercent: 50,
      windows: Array.from({ length: 24 }, (_, idx) => ({
        id: `m-${idx + 1}`,
        label: `model-bucket-${idx + 1}`,
        percentUsed: 25,
      })),
    },
  ];
  const hugeP0 = formatLimitsDashboard(hugeProfile, 80, {
    maxChars: 750,
    page: 0,
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.ok(hugeP0.totalPages >= 2);
  const hugeCombined = Array.from({ length: hugeP0.totalPages }, (_, i) => {
    const d = formatLimitsDashboard(hugeProfile, 80, {
      maxChars: 750,
      page: i,
      fetchedAt: "2026-11-28T05:00:00.000Z",
    });
    assert.ok(d.textHtml.length <= 750);
    assertBalancedTelegramHtml(d.textHtml);
    return d.textHtml;
  }).join("\n");
  for (let idx = 0; idx < 24; idx++) {
    assert.match(hugeCombined, new RegExp(`model-bucket-${idx + 1}`));
  }

  // Keyboard layout: 2 columns, active filter marker, conditional prev/next, callback_data < 64 bytes
  const kbSingle = buildLimitsReplyMarkup({ filter: "all", page: 0, totalPages: 1 });
  assert.equal(kbSingle.inline_keyboard.length, 4);
  assert.match(kbSingle.inline_keyboard[0][0].text, /^✓ /);
  assert.equal(kbSingle.inline_keyboard[0][1].callback_data, "lim:f:warnings:0");
  assert.equal(kbSingle.inline_keyboard[1][0].callback_data, "lim:f:chatgpt:0");
  assert.equal(kbSingle.inline_keyboard[1][1].callback_data, "lim:f:gemini:0");
  assert.equal(kbSingle.inline_keyboard[2][0].callback_data, "lim:f:aistudio:0");
  assert.equal(kbSingle.inline_keyboard[2][1].callback_data, "lim:f:m365:0");
  assert.equal(kbSingle.inline_keyboard[3][0].callback_data, "lim:r:all:0");
  assert.equal(kbSingle.inline_keyboard[3][1].callback_data, "cmd:menu");

  const kbMid = buildLimitsReplyMarkup({ filter: "warnings", page: 1, totalPages: 3 });
  assert.equal(kbMid.inline_keyboard.length, 5);
  assert.match(kbMid.inline_keyboard[0][1].text, /^✓ /);
  assert.deepEqual(
    kbMid.inline_keyboard[3].map((b) => b.callback_data),
    ["lim:p:warnings:0", "lim:p:warnings:2"],
  );
  assert.equal(kbMid.inline_keyboard[4][0].callback_data, "lim:r:warnings:1");

  const kbFirstMulti = buildLimitsReplyMarkup({ filter: "gemini", page: 0, totalPages: 2 });
  assert.deepEqual(
    kbFirstMulti.inline_keyboard[3].map((b) => b.callback_data),
    ["lim:p:gemini:1"],
  );

  for (const row of [...kbSingle.inline_keyboard, ...kbMid.inline_keyboard]) {
    assert.ok(row.length <= 2);
    for (const btn of row) {
      assert.ok(Buffer.byteLength(btn.callback_data, "utf8") < 64);
    }
  }
});

test("limit formatter helpers handle progress bar, labels and reset format edge cases", () => {
  assert.equal(renderQuotaProgressBar(0), "░░░░░░░░░░");
  assert.equal(renderQuotaProgressBar(34), "███░░░░░░░");
  assert.equal(renderQuotaProgressBar(100), "██████████");

  assert.equal(resolveWindowUsedPercent({ remainingPercent: 35 }), 65);
  assert.equal(resolveWindowUsedPercent({ percentUsed: null }), null);
  assert.equal(resolveWindowUsedPercent({ remainingPercent: -5 }), null);
  assert.equal(resolveWindowUsedPercent({ remainingPercent: 120 }), null);

  assert.equal(normalizeLimitBucketLabel("5-hour"), "Khung 5 giờ");
  assert.equal(normalizeLimitBucketLabel("5-hour limit"), "Khung 5 giờ");
  assert.equal(normalizeLimitBucketLabel("Weekly limit"), "Khung 7 ngày");
  assert.equal(normalizeLimitBucketLabel("Code Review · 5-hour limit"), "Code Review · Khung 5 giờ");
  assert.equal(normalizeLimitBucketLabel("Code Review · Weekly limit"), "Code Review · Khung 7 ngày");
  assert.equal(normalizeLimitBucketLabel("12-hour limit"), "Khung 12 giờ");
  assert.equal(normalizeLimitBucketLabel("3-day limit"), "Khung 3 ngày");
  assert.equal(normalizeLimitBucketLabel("7 days"), "Khung 7 ngày");
  assert.equal(normalizeLimitBucketLabel("gemini-2.5-flash"), "gemini-2.5-flash");
  assert.equal(normalizeLimitBucketLabel(""), "Hạn mức");

  // Reset format dd/MM HH:mm in Asia/Ho_Chi_Minh + ambiguity-free fallback
  assert.equal(formatLimitResetTime("2026-11-28T17:05:00.000Z", "fallback"), "29/11 00:05");
  assert.equal(formatLimitResetTime("2026-11-28T09:00:00+07:00", null), "28/11 09:00");
  assert.equal(formatLimitResetTime("2026-11-28", "Thứ 2"), "Thứ 2");
  assert.equal(formatLimitResetTime("2026-11-28T09:00:00", "09:00 UTC"), "09:00 UTC");
  assert.equal(formatLimitResetTime("invalid-date", "2 giờ nữa"), "2 giờ nữa");
  assert.equal(formatLimitResetTime(null, "in 2 hours"), "2 giờ nữa");
  assert.equal(formatLimitResetTime(null, "in 1h 30m"), "1 giờ 30 phút nữa");
  assert.equal(formatLimitResetTime(null, "11:30 UTC"), "11:30 UTC");
  assert.equal(formatLimitResetTime(null, null), null);

  assert.equal(
    isPassiveExhaustedEntry({
      providerId: "aistudio",
      profileId: "p1",
      profileName: "P1",
      status: "ok",
      support: "unsupported",
      rawSummary: "rate limit 429",
      maxUsedPercent: 0,
      windows: [{ label: "gemini-2.5-pro", percentUsed: null, resetText: "18:00" }],
    }),
    false,
  );
  assert.equal(
    isPassiveExhaustedEntry({
      providerId: "chatgpt",
      profileId: "p2",
      profileName: "P2",
      status: "exhausted",
      support: "supported",
      maxUsedPercent: 100,
      windows: [{ label: "5-hour limit", percentUsed: 100 }],
    }),
    false,
  );
  assert.equal(
    isPassiveExhaustedEntry({
      providerId: "aistudio",
      profileId: "p3",
      profileName: "P3",
      status: "exhausted",
      support: "unsupported",
      maxUsedPercent: 0,
      windows: [{ label: "gemini-2.5-pro", percentUsed: 100, severity: "exhausted" }],
    }),
    true,
  );
});

test("TelegramBotService handles /limits, filter/refresh callbacks with snapshot cache, auth guard, and menu compatibility", async () => {
  const sentMessages = [];
  const editedMessages = [];
  const callbackAnswers = [];
  let fetchCount = 0;
  let nextResult = {
    ok: true,
    entries: [
      {
        providerId: "chatgpt",
        profileId: "main",
        profileName: "Main <GPT>",
        status: "ok",
        isActive: true,
        planName: "Plus",
        maxUsedPercent: 30,
        windows: [{ id: "5h", label: "5h", percentUsed: 30 }],
      },
      {
        providerId: "gemini",
        profileId: "gem-warn",
        profileName: "Gem Warn",
        status: "ok",
        maxUsedPercent: 90,
        windows: [{ id: "daily", label: "daily", percentUsed: 90 }],
      },
    ],
  };

  const apiClient = {
    sendMessage: async (params) => {
      sentMessages.push(params);
      return { ok: true, result: { message_id: 101 } };
    },
    editMessageText: async (params) => {
      editedMessages.push(params);
      return { ok: true, result: {} };
    },
    answerCallbackQuery: async (params) => {
      callbackAnswers.push(params);
      return { ok: true, result: true };
    },
  };

  const settingsStore = {
    getInternal: () => ({
      telegram: {
        botToken: "mock-token",
        allowedChatId: "1001",
        allowedUserId: "2002",
        maxReplayAgeSec: 300,
      },
      gateway: {
        baseUrl: "http://127.0.0.1:4321",
        limitWarnThresholdPercent: 80,
        healthPollIntervalSec: 30,
        reasoningEffort: "medium",
        allowM365Copilot: false,
      },
    }),
  };

  const threadStore = {
    getOrCreate: (chatId, topicId, title = "") => ({
      threadKey: topicId === null ? `${chatId}:main` : `${chatId}:${topicId}`,
      chatId,
      topicId,
      title,
      modelOverride: null,
      reasoningEffort: null,
      codexThreadId: null,
    }),
  };

  const bot = new TelegramBotService(
    apiClient,
    settingsStore,
    {},
    threadStore,
    {},
    { setOnMessageSent: () => {} },
    {},
    {},
    { log: () => {} },
    { info: () => {}, warn: () => {}, error: () => {} },
  );

  bot.setGatewayWatcher({
    fetchLimits: async () => {
      fetchCount += 1;
      return nextResult;
    },
  });

  // 1) /limits sends new dashboard message (default all)
  await bot.handleUpdate({
    message: {
      message_id: 10,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1001, type: "private" },
      from: { id: 2002 },
      text: "/limits",
    },
  });
  assert.equal(fetchCount, 1);
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].textHtml, /AI QUOTA DASHBOARD/);
  assert.match(sentMessages[0].textHtml, /Main &lt;GPT&gt;/);
  assert.match(sentMessages[0].textHtml, /Gem Warn/);
  assert.equal(sentMessages[0].replyMarkup.inline_keyboard[0][0].callback_data, "lim:f:all:0");

  // 2) Filter callback reuses snapshot cache and uses editMessageText
  await bot.handleUpdate({
    callback_query: {
      id: "cb-filter-warn",
      from: { id: 2002 },
      data: "lim:f:warnings:0",
      message: { message_id: 101, chat: { id: 1001 } },
    },
  });
  assert.equal(fetchCount, 1);
  assert.equal(editedMessages.length, 1);
  assert.equal(editedMessages[0].messageId, 101);
  assert.doesNotMatch(editedMessages[0].textHtml, /Main &lt;GPT&gt;/);
  assert.match(editedMessages[0].textHtml, /Gem Warn/);
  assert.match(editedMessages[0].replyMarkup.inline_keyboard[0][1].text, /^✓ /);
  assert.equal(editedMessages[0].replyMarkup.inline_keyboard[3][0].callback_data, "lim:r:warnings:0");

  // 3) Refresh callback calls fetchLimits again and keeps active filter (warnings)
  nextResult = {
    ok: true,
    entries: [
      ...nextResult.entries,
      {
        providerId: "chatgpt",
        profileId: "new-warn",
        profileName: "New Exhausted",
        status: "exhausted",
        maxUsedPercent: 100,
        windows: [{ id: "5h", label: "5h", percentUsed: 100 }],
      },
    ],
  };
  await bot.handleUpdate({
    callback_query: {
      id: "cb-refresh-warn",
      from: { id: 2002 },
      data: "lim:r:warnings:0",
      message: { message_id: 101, chat: { id: 1001 } },
    },
  });
  assert.equal(fetchCount, 2);
  assert.equal(editedMessages.length, 2);
  assert.match(editedMessages[1].textHtml, /New Exhausted/);
  assert.doesNotMatch(editedMessages[1].textHtml, /Main &lt;GPT&gt;/);
  assert.equal(editedMessages[1].replyMarkup.inline_keyboard[3][0].callback_data, "lim:r:warnings:0");

  // 4) Legacy cmd:limits callback remains compatible and uses editMessageText
  await bot.handleUpdate({
    callback_query: {
      id: "cb-legacy-limits",
      from: { id: 2002 },
      data: "cmd:limits",
      message: { message_id: 101, chat: { id: 1001 } },
    },
  });
  assert.equal(fetchCount, 3);
  assert.equal(editedMessages.length, 3);
  assert.match(editedMessages[2].textHtml, /Main &lt;GPT&gt;/);

  // 5) Unauthorized callback is ignored without fetching or editing
  await bot.handleUpdate({
    callback_query: {
      id: "cb-unauth",
      from: { id: 9999 },
      data: "lim:r:all:0",
      message: { message_id: 101, chat: { id: 1001 } },
    },
  });
  assert.equal(fetchCount, 3);
  assert.equal(editedMessages.length, 3);
  assert.equal(callbackAnswers.length, 3);

  // 6) Gateway error renders escaped error + retry button keeping filter
  nextResult = { ok: false, entries: [], error: "Bad <Gateway> 502" };
  await bot.handleUpdate({
    callback_query: {
      id: "cb-err",
      from: { id: 2002 },
      data: "lim:r:gemini:0",
      message: { message_id: 101, chat: { id: 1001 } },
    },
  });
  assert.equal(fetchCount, 4);
  assert.equal(editedMessages.length, 4);
  assert.match(editedMessages[3].textHtml, /Bad &lt;Gateway&gt; 502/);
  assert.equal(editedMessages[3].replyMarkup.inline_keyboard[0][0].callback_data, "lim:r:gemini:0");
  assert.equal(editedMessages[3].replyMarkup.inline_keyboard[0][1].callback_data, "cmd:menu");
});

test("formatQuotaPercent avoids false 100% below 100 and false 0% above 0", () => {
  assert.equal(formatQuotaPercent(0), "0%");
  assert.equal(formatQuotaPercent(0.01), "0.1%");
  assert.equal(formatQuotaPercent(0.4), "0.4%");
  assert.equal(formatQuotaPercent(34), "34%");
  assert.equal(formatQuotaPercent(34.5), "34.5%");
  assert.equal(formatQuotaPercent(99.9), "99.9%");
  assert.equal(formatQuotaPercent(99.99), "99.9%");
  assert.equal(formatQuotaPercent(100), "100%");

  const html = formatLimitsHtml(
    [
      {
        providerId: "chatgpt",
        profileId: "near-full",
        profileName: "Near Full",
        status: "ok",
        maxUsedPercent: 99.9,
        windows: [
          { id: "5h", label: "5h", percentUsed: 99.9 },
          { id: "7d", label: "7d", percentUsed: 0.2 },
        ],
      },
    ],
    80,
    { fetchedAt: "2026-11-28T05:00:00.000Z" },
  );
  assertBalancedTelegramHtml(html);
  assert.match(html, /<b>99\.9%<\/b>/);
  assert.doesNotMatch(html, /<b>100%<\/b>/);
  const profileBody = html.slice(html.indexOf("━━"));
  assert.doesNotMatch(profileBody, /🔴 Hết quota/);
  assert.match(html, /<b>0\.2%<\/b>/);
  assert.doesNotMatch(html, /<b>0%<\/b>/);
});

test("pagination handles long ampersand/emoji rawSummary, long bucket labels and long profiles under 4096 without splitting surrogate pairs or dropping buckets", () => {
  const hasLoneSurrogate = (text) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

  const entries = [
    {
      providerId: "chatgpt",
      profileId: "long-summary",
      profileName: `${"Profile<&>😀".repeat(25)}`,
      planName: `${"Plan&Team🚀".repeat(15)}`,
      status: "exhausted",
      support: "supported",
      rawSummary: `${"😀&".repeat(650)}`,
      maxUsedPercent: 100,
      windows: [],
    },
    {
      providerId: "gemini",
      profileId: "long-bucket",
      profileName: `${"GeminiLongName&<>🔥".repeat(20)}`,
      status: "ok",
      maxUsedPercent: 55,
      windows: [
        {
          id: "b1",
          label: `${"model-super-long-&-emoji-🎯-".repeat(20)}`,
          percentUsed: 55,
          resetText: `${"reset-note-&-🕒-".repeat(15)}`,
        },
        {
          id: "b2",
          label: "short-bucket-must-survive",
          percentUsed: 12,
        },
      ],
    },
  ];

  const first = formatLimitsDashboard(entries, 80, {
    maxChars: 750,
    page: 0,
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  assert.ok(first.totalPages >= 2);

  const pages = [];
  for (let i = 0; i < first.totalPages; i++) {
    const page = formatLimitsDashboard(entries, 80, {
      maxChars: 750,
      page: i,
      fetchedAt: "2026-11-28T05:00:00.000Z",
    });
    assert.ok(page.textHtml.length <= 750, `Page ${i} exceeded 750: ${page.textHtml.length}`);
    assert.ok(page.textHtml.length <= 4096);
    assert.equal(hasLoneSurrogate(page.textHtml), false, `Lone surrogate on page ${i}`);
    assertBalancedTelegramHtml(page.textHtml);
    pages.push(page.textHtml);
  }
  const combined = pages.join("\n");
  assert.match(combined, /…/);
  assert.match(combined, /model-super-long/);
  assert.match(combined, /short-bucket-must-survive/);
  assert.match(combined, /55%/);
  assert.match(combined, /12%/);

  // Also verify default 4096-safe pagination with huge ampersand rawSummary
  const defaultFirst = formatLimitsDashboard([entries[0]], 80, {
    page: 0,
    fetchedAt: "2026-11-28T05:00:00.000Z",
  });
  for (let i = 0; i < defaultFirst.totalPages; i++) {
    const page = formatLimitsDashboard([entries[0]], 80, {
      page: i,
      fetchedAt: "2026-11-28T05:00:00.000Z",
    });
    assert.ok(page.textHtml.length <= 4096);
    assert.equal(hasLoneSurrogate(page.textHtml), false);
    assertBalancedTelegramHtml(page.textHtml);
  }
});

test("lim callback acknowledges before Gateway fetch and reports failure when editMessageText fails", async () => {
  const events = [];
  let editShouldFail = false;

  const bot = new TelegramBotService(
    {
      sendMessage: async () => ({ ok: true, result: { message_id: 201 } }),
      editMessageText: async () => {
        events.push("editMessageText");
        return editShouldFail
          ? { ok: false, error: "Telegram API lỗi: Bad Request: message to edit not found" }
          : { ok: true, result: {} };
      },
      answerCallbackQuery: async (params) => {
        events.push(`answerCallbackQuery:${params.text ?? ""}`);
        return { ok: true, result: true };
      },
    },
    {
      getInternal: () => ({
        telegram: {
          botToken: "mock-token",
          allowedChatId: "1001",
          allowedUserId: "2002",
          maxReplayAgeSec: 300,
        },
        gateway: {
          baseUrl: "http://127.0.0.1:4321",
          limitWarnThresholdPercent: 80,
          healthPollIntervalSec: 30,
          reasoningEffort: "medium",
          allowM365Copilot: false,
        },
      }),
    },
    {},
    {
      getOrCreate: (chatId, topicId) => ({
        threadKey: `${chatId}:${topicId ?? "main"}`,
        chatId,
        topicId,
        title: "",
        modelOverride: null,
        reasoningEffort: null,
        codexThreadId: null,
      }),
    },
    {},
    { setOnMessageSent: () => {} },
    {},
    {},
    { log: () => {} },
    { info: () => {}, warn: () => {}, error: () => {} },
  );

  bot.setGatewayWatcher({
    fetchLimits: async () => {
      events.push("fetchLimits");
      return {
        ok: true,
        entries: [
          {
            providerId: "gemini",
            profileId: "g1",
            profileName: "Gem",
            status: "ok",
            maxUsedPercent: 50,
            windows: [{ id: "daily", label: "daily", percentUsed: 50 }],
          },
        ],
      };
    },
  });

  await bot.handleUpdate({
    callback_query: {
      id: "cb-ack-order",
      from: { id: 2002 },
      data: "lim:r:all:0",
      message: { message_id: 201, chat: { id: 1001 } },
    },
  });

  assert.equal(events[0], "answerCallbackQuery:Đang làm mới quota...");
  assert.equal(events[1], "fetchLimits");
  assert.equal(events[2], "editMessageText");

  editShouldFail = true;
  const outcome = await bot.handleLimitsCommand("mock-token", "1001", null, 80, 201, {
    filter: "all",
    page: 0,
    useCache: false,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /message to edit not found/);
});
