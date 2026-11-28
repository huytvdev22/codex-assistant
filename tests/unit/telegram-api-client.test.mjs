import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TelegramApiClient } from "../../dist/telegram/telegram-api-client.js";

describe("TelegramApiClient", () => {
  it("gửi đúng payload setMyCommands cho default, all_group_chats, chat và chat_member", async () => {
    const requests = [];
    const client = new TelegramApiClient({
      apiBaseUrl: "https://api.telegram.test",
      fetchImpl: async (url, init) => {
        requests.push({
          url: String(url),
          body: JSON.parse(String(init.body)),
        });
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      },
    });

    const commands = [{ command: "approval", description: "Chế độ duyệt" }];

    await client.setMyCommands("123:secret-token", commands);
    await client.setMyCommands("123:secret-token", commands, { type: "all_group_chats" });
    await client.setMyCommands("123:secret-token", commands, { type: "chat", chat_id: "-100999" });
    await client.setMyCommands("123:secret-token", commands, {
      type: "chat_member",
      chat_id: "-100999",
      user_id: 2002,
    });

    assert.equal(requests.length, 4);
    assert.equal(requests[0].url, "https://api.telegram.test/bot123:secret-token/setMyCommands");
    assert.deepEqual(requests[0].body, { commands });
    assert.deepEqual(requests[1].body, { commands, scope: { type: "all_group_chats" } });
    assert.deepEqual(requests[2].body, { commands, scope: { type: "chat", chat_id: "-100999" } });
    assert.deepEqual(requests[3].body, {
      commands,
      scope: { type: "chat_member", chat_id: "-100999", user_id: 2002 },
    });
  });

  it("xử lý ok:false, JSON không hợp lệ và lỗi fetch reject mà không bao giờ lộ bot token", async () => {
    const token = "99999:super-secret-bot-token";
    let mode = "ok_false";

    const client = new TelegramApiClient({
      apiBaseUrl: "https://api.telegram.test",
      fetchImpl: async () => {
        if (mode === "ok_false") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: `Bad Request at /bot${token}/setMyCommands`,
            }),
            { status: 400 },
          );
        }
        if (mode === "invalid_json") {
          return new Response("<html>gateway error</html>", { status: 200 });
        }
        throw new Error(`network failure calling https://api.telegram.test/bot${token}/setMyCommands`);
      },
    });

    const r1 = await client.setMyCommands(token, [{ command: "approval", description: "Duyệt" }]);
    assert.equal(r1.ok, false);
    assert.equal(r1.statusCode, 400);
    assert.equal(r1.errorCode, 400);
    assert.ok(r1.error);
    assert.equal(r1.error.includes(token), false);
    assert.match(r1.error, /\*\*\*/);

    mode = "invalid_json";
    const r2 = await client.setMyCommands(token, [{ command: "approval", description: "Duyệt" }]);
    assert.equal(r2.ok, false);
    assert.equal(r2.statusCode, 200);
    assert.match(r2.error, /Phản hồi Telegram API không hợp lệ \(HTTP 200\)/);

    mode = "reject";
    const r3 = await client.setMyCommands(token, [{ command: "approval", description: "Duyệt" }]);
    assert.equal(r3.ok, false);
    assert.ok(r3.error);
    assert.equal(r3.error.includes(token), false);
    assert.match(r3.error, /\*\*\*/);
  });
});
