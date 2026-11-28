import test from "node:test";
import assert from "node:assert/strict";
import { GatewayHealthWatcher } from "../../dist/gateway/gateway-health-watcher.js";
import {
  formatLimitResetTime,
  formatLimitsHtml,
  isPassiveExhaustedEntry,
  normalizeLimitBucketLabel,
  resolveWindowUsedPercent,
} from "../../dist/telegram/limits-formatter.js";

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

test("formatLimitsHtml renders actual gateway buckets, credits, ChatGPT scopes, and passive vs supported exhausted", () => {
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
          percentUsed: 30,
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
          percentUsed: 15,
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

  const html = formatLimitsHtml(entries, 80);

  // HTML escaping
  assert.match(html, /Main &lt;Admin&gt;/);
  assert.match(html, /Plus &amp; Team/);
  assert.match(html, /Thứ 2 &lt;next&gt;/);

  // Active & warning markers + credits bucket
  assert.match(html, /<b>chatgpt<\/b> \(Main &lt;Admin&gt; · <i>Plus &amp; Team<\/i>\) 🟢 ⚠️/);
  assert.match(html, /💳 Credits: 12\.50 credits còn lại · 2 reset pass khả dụng/);
  assert.match(html, /💳 Credits: Không giới hạn/);
  assert.doesNotMatch(html, /▸ Credits:/);
  assert.doesNotMatch(html, /đặt lại: 2 reset pass/);

  // Vietnamese labels + Code Review scope + consistent % used + resetAt Asia/Ho_Chi_Minh 24h + resetText fallback + unknown preserved
  assert.match(html, /▸ Khung 5 giờ: đã dùng <b>30%<\/b> · đặt lại: 16:00 28\/11/);
  assert.match(html, /▸ Khung 7 ngày: đã dùng <b>82%<\/b> · đặt lại: Thứ 2 &lt;next&gt;/);
  assert.match(html, /▸ Code Review · Khung 5 giờ: đã dùng <b>15%<\/b>/);
  assert.match(html, /▸ Khung 24 giờ: chưa rõ mức dùng · đặt lại: 00:00/);

  // Supported ChatGPT exhausted is normal quota exhaustion, never passive cooldown
  assert.match(html, /<b>chatgpt<\/b> \(Pro Exhausted\) ⚠️/);
  assert.match(html, /▸ Khung 5 giờ: đã dùng <b>100%<\/b> · đặt lại: 17:00 28\/11/);

  // AI Studio passive exhausted cooldown (shown as model cooldown even when percentUsed is 100)
  assert.match(html, /<b>aistudio<\/b> \(Work\) 🟢/);
  assert.match(html, /⏳ Tạm hết lượt theo model \(ghi nhận thụ động\)/);
  assert.match(html, /▸ gemini-2\.5-pro: đang cooldown · đặt lại: 18:30 28\/11/);

  // AI Studio unsupported direct quota measurement (never falsely classified by rawSummary)
  assert.match(html, /<b>aistudio<\/b> \(Personal\)/);
  assert.match(html, /ℹ️ Không hỗ trợ đo quota trực tiếp/);

  // AI Studio signed_out status warning
  assert.match(html, /<b>aistudio<\/b> \(Expired\) ⚠️/);
  assert.match(html, /⚠️ Chưa đăng nhập/);

  // Never invent 0% or 100% for unsupported / unknown entries
  assert.doesNotMatch(html, /Personal[\s\S]*0%/);
  assert.doesNotMatch(html, /Work[\s\S]*0%/);
  assert.doesNotMatch(html, /Work[\s\S]*100%/);
  assert.doesNotMatch(html, /Khung 24 giờ: đã dùng/);
});

test("limit formatter helpers handle edge cases", () => {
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

  assert.equal(formatLimitResetTime("2026-11-28T17:05:00.000Z", "fallback"), "00:05 29/11");
  assert.equal(formatLimitResetTime("invalid-date", "2 giờ nữa"), "2 giờ nữa");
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
