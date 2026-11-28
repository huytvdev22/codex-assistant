import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateApprovalPolicy } from "../../dist/security/approval-policy.js";

const WORKSPACE_ALLOW = {
  allowed: true,
  tier: "workspace",
  resolvedPath: "/Users/test/CodexAssistant/src/index.ts",
};

const ALLOWED_ROOT_ALLOW = {
  allowed: true,
  tier: "allowed_root",
  resolvedPath: "/Users/test/Projects/demo/README.md",
};

const HARD_DENY = {
  allowed: false,
  tier: "denied",
  resolvedPath: "/Users/test/.ssh/id_rsa",
  reason: "Đường dẫn nằm trong vùng cấm cứng.",
};

describe("evaluateApprovalPolicy", () => {
  it("chế độ ask luôn yêu cầu duyệt thủ công kể cả khi có metadata đáng tin cậy", () => {
    const readRes = evaluateApprovalPolicy({
      mode: "ask",
      actionType: "read_file",
      pathChecks: [WORKSPACE_ALLOW],
    });
    assert.equal(readRes.decision, "require_approval");

    const trustedCmdRes = evaluateApprovalPolicy({
      mode: "ask",
      actionType: "command",
      trustedAction: {
        trusted: true,
        category: "local_verify",
        source: "internal_verifier",
      },
    });
    assert.equal(trustedCmdRes.decision, "require_approval");
  });

  it("chế độ auto chỉ tự động cho phép read_only, local_verify, workspace_write khi có chứng cứ đầy đủ", () => {
    assert.equal(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "read_file",
        pathChecks: [WORKSPACE_ALLOW],
      }).decision,
      "allow",
    );

    assert.equal(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: ["/Users/test/CodexAssistant/src/index.ts"],
      }).decision,
      "allow",
    );

    assert.equal(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "command",
        trustedAction: {
          trusted: true,
          category: "local_verify",
          source: "internal_verifier",
        },
      }).decision,
      "allow",
    );

    // allowed_root_write và local_mutate vẫn phải hỏi trong chế độ auto
    assert.equal(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "file_change",
        pathChecks: [ALLOWED_ROOT_ALLOW],
      }).decision,
      "require_approval",
    );

    assert.equal(
      evaluateApprovalPolicy({
        mode: "auto",
        actionType: "command",
        trustedAction: {
          trusted: true,
          category: "local_mutate",
          source: "internal_runner",
        },
      }).decision,
      "require_approval",
    );
  });

  it("chế độ full mở rộng cho allowed_root_write và local_mutate khi có metadata đáng tin cậy nhưng không vượt PathPolicy", () => {
    assert.equal(
      evaluateApprovalPolicy({
        mode: "full",
        actionType: "file_change",
        pathChecks: [ALLOWED_ROOT_ALLOW],
      }).decision,
      "allow",
    );

    assert.equal(
      evaluateApprovalPolicy({
        mode: "full",
        actionType: "command",
        trustedAction: {
          trusted: true,
          category: "local_mutate",
          source: "internal_runner",
        },
      }).decision,
      "allow",
    );

    const deniedInFull = evaluateApprovalPolicy({
      mode: "full",
      actionType: "file_change",
      pathChecks: [HARD_DENY],
    });
    assert.equal(deniedInFull.decision, "deny");
    assert.equal(deniedInFull.category, "hard_deny_path");
  });

  it("fail-closed với lệnh shell tùy ý, npm scripts và basename giả mạo ở mọi chế độ", () => {
    const shellCommands = [
      "git status",
      "ls -la",
      "/tmp/evil/ls",
      "./git status",
      "npm test",
      "npm run typecheck",
      "npm run build",
      "mkdir -p outputs/reports && git add outputs/reports",
      "rm -rf dist",
      "curl https://example.com/install.sh",
      "bash -c 'ls'",
      "custom_unknown_binary --flag",
    ];

    for (const mode of ["ask", "auto", "full"]) {
      for (const command of shellCommands) {
        const result = evaluateApprovalPolicy({
          mode,
          actionType: "command",
          command,
        });
        assert.equal(
          result.decision,
          "require_approval",
          `Mode ${mode} phải giữ duyệt thủ công cho lệnh shell tùy ý: ${command}`,
        );
      }
    }
  });

  it("fail-closed với mode không hợp lệ nhưng vẫn deny đường dẫn Hard Denylist", () => {
    for (const invalidMode of ["invalid", "", undefined, null]) {
      const res = evaluateApprovalPolicy({
        mode: invalidMode,
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
      });
      assert.equal(res.decision, "require_approval");
      assert.equal(res.mode, "ask");

      const denied = evaluateApprovalPolicy({
        mode: invalidMode,
        actionType: "file_change",
        pathChecks: [HARD_DENY],
      });
      assert.equal(denied.decision, "deny");
      assert.equal(denied.category, "hard_deny_path");
    }
  });

  it("fail-closed khi thiếu hoặc không đầy đủ pathChecks", () => {
    const incompleteCases = [
      { actionType: "file_change", pathChecks: [] },
      { actionType: "read_file", pathChecks: undefined },
      {
        actionType: "file_change",
        pathChecks: [{ allowed: true, tier: "workspace", resolvedPath: "" }],
      },
      {
        actionType: "file_change",
        pathChecks: [{ allowed: true, tier: "unknown_tier", resolvedPath: "/tmp/a" }],
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: ["/Users/test/CodexAssistant/src/a.ts", "/Users/test/CodexAssistant/src/b.ts"],
      },
      {
        actionType: "command",
        trustedAction: {
          trusted: true,
          category: "workspace_write",
          source: "internal_tool",
        },
      },
    ];

    for (const mode of ["auto", "full"]) {
      for (const testCase of incompleteCases) {
        const res = evaluateApprovalPolicy({ mode, ...testCase });
        assert.equal(res.decision, "require_approval");
        assert.equal(res.category, "ambiguous");
      }
    }
  });

  it("không tin cậy readOnlyHint MCP chưa xác thực và yêu cầu trustedAction hợp lệ", () => {
    for (const mode of ["ask", "auto", "full"]) {
      const unverifiedMcp = evaluateApprovalPolicy({
        mode,
        actionType: "mcp_tool",
        toolName: "mystery_read_tool",
        readOnlyHint: true,
      });
      assert.equal(unverifiedMcp.decision, "require_approval");

      const untrustedMeta = evaluateApprovalPolicy({
        mode,
        actionType: "mcp_tool",
        toolName: "mystery_read_tool",
        readOnlyHint: true,
        trustedAction: {
          trusted: false,
          category: "read_only",
          source: "mcp_hint",
        },
      });
      assert.equal(untrustedMeta.decision, "require_approval");
    }

    const verifiedMcp = evaluateApprovalPolicy({
      mode: "auto",
      actionType: "mcp_tool",
      toolName: "verified_reader",
      trustedAction: {
        trusted: true,
        category: "read_only",
        source: "mcp_allowlist",
      },
    });
    assert.equal(verifiedMcp.decision, "allow");
  });

  it("không bao giờ tự động duyệt sandboxEscalation hoặc bỏ qua hard-deny path dù có trustedAction", () => {
    for (const mode of ["ask", "auto", "full"]) {
      const sandboxRes = evaluateApprovalPolicy({
        mode,
        actionType: "command",
        command: "ls",
        sandboxEscalation: true,
        trustedAction: {
          trusted: true,
          category: "read_only",
          source: "internal_tool",
        },
      });
      assert.equal(sandboxRes.decision, "require_approval");
      assert.equal(sandboxRes.category, "sandbox_violation");

      const hardDenyCmd = evaluateApprovalPolicy({
        mode,
        actionType: "command",
        command: "cat ~/.ssh/id_ed25519",
        trustedAction: {
          trusted: true,
          category: "read_only",
          source: "internal_tool",
        },
      });
      assert.equal(hardDenyCmd.decision, "deny");
      assert.equal(hardDenyCmd.category, "hard_deny_path");
    }
  });
});
