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
      targetPaths: [WORKSPACE_ALLOW.resolvedPath],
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
        targetPaths: [WORKSPACE_ALLOW.resolvedPath],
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
        targetPaths: [ALLOWED_ROOT_ALLOW.resolvedPath],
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
        targetPaths: [ALLOWED_ROOT_ALLOW.resolvedPath],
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
        targetPaths: [WORKSPACE_ALLOW.resolvedPath],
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

  it("ưu tiên từ chối hard_deny_path trước bằng chứng đường dẫn sai định dạng hoặc không đầy đủ", () => {
    const malformedBeforeDeniedCases = [
      {
        actionType: "file_change",
        pathChecks: [null, HARD_DENY],
      },
      {
        actionType: "read_file",
        pathChecks: [{ allowed: true, tier: "workspace", resolvedPath: "" }, HARD_DENY],
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, HARD_DENY],
        targetPaths: [],
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, HARD_DENY],
        targetPaths: "not-an-array",
      },
    ];

    for (const mode of ["ask", "auto", "full"]) {
      for (const testCase of malformedBeforeDeniedCases) {
        const res = evaluateApprovalPolicy({ mode, ...testCase });
        assert.equal(res.decision, "deny");
        assert.equal(res.category, "hard_deny_path");
      }
    }
  });

  it("không tự động duyệt khi bằng chứng đường dẫn trùng lặp hoặc sai kiểu dữ liệu", () => {
    const duplicateAndMalformedCases = [
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, WORKSPACE_ALLOW],
        targetPaths: [
          "/Users/test/CodexAssistant/src/a.ts",
          "/Users/test/CodexAssistant/src/b.ts",
        ],
      },
      {
        actionType: "read_file",
        pathChecks: [
          WORKSPACE_ALLOW,
          {
            allowed: true,
            tier: "workspace",
            resolvedPath: "/Users/test/CodexAssistant/src/../src/index.ts",
          },
        ],
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: [
          "/Users/test/CodexAssistant/src/index.ts",
          "/Users/test/CodexAssistant/src/index.ts",
        ],
      },
      {
        actionType: "file_change",
        pathChecks: "not-an-array",
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: "not-an-array",
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, [WORKSPACE_ALLOW]],
      },
    ];

    for (const mode of ["auto", "full"]) {
      for (const testCase of duplicateAndMalformedCases) {
        const res = evaluateApprovalPolicy({ mode, ...testCase });
        assert.equal(res.decision, "require_approval");
        assert.equal(res.category, "ambiguous");
      }
    }
  });

  it("yêu cầu targetPaths tường minh cho hành động phụ thuộc đường dẫn và chặn khi thiếu targetPaths", () => {
    const absentTargetCases = [
      {
        actionType: "read_file",
        pathChecks: [WORKSPACE_ALLOW],
      },
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
      },
      {
        actionType: "command",
        pathChecks: [WORKSPACE_ALLOW],
        trustedAction: {
          trusted: true,
          category: "workspace_write",
          source: "internal_tool",
        },
      },
    ];

    for (const mode of ["auto", "full"]) {
      for (const testCase of absentTargetCases) {
        const res = evaluateApprovalPolicy({ mode, ...testCase });
        assert.equal(res.decision, "require_approval");
        assert.equal(res.category, "ambiguous");
      }
    }
  });

  it("chặn tự động duyệt khi targetPaths lệch cùng số lượng, có check thừa, đường dẫn tương đối hoặc symlink alias", () => {
    const workspaceAllowSecond = {
      allowed: true,
      tier: "workspace",
      resolvedPath: "/Users/test/CodexAssistant/src/other.ts",
    };

    const mismatchAndAliasCases = [
      // Cùng số lượng (1 vs 1) nhưng lệch đường dẫn
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: ["/Users/test/CodexAssistant/src/other.ts"],
      },
      // Cùng số lượng (2 vs 2) nhưng một đường dẫn không khớp
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, workspaceAllowSecond],
        targetPaths: [
          "/Users/test/CodexAssistant/src/index.ts",
          "/Users/test/CodexAssistant/src/unrelated.ts",
        ],
      },
      // Dư check (extra checks: 2 pathChecks cho 1 targetPath)
      {
        actionType: "file_change",
        pathChecks: [WORKSPACE_ALLOW, workspaceAllowSecond],
        targetPaths: ["/Users/test/CodexAssistant/src/index.ts"],
      },
      // Đường dẫn tương đối không được tự động khớp
      {
        actionType: "read_file",
        pathChecks: [WORKSPACE_ALLOW],
        targetPaths: ["src/index.ts"],
      },
      // Symlink alias (ví dụ /tmp vs /private/tmp) không khớp bảo thủ -> hỏi thủ công
      {
        actionType: "file_change",
        pathChecks: [
          {
            allowed: true,
            tier: "allowed_root",
            resolvedPath: "/private/tmp/demo/file.txt",
          },
        ],
        targetPaths: ["/tmp/demo/file.txt"],
      },
    ];

    for (const mode of ["auto", "full"]) {
      for (const testCase of mismatchAndAliasCases) {
        const res = evaluateApprovalPolicy({ mode, ...testCase });
        assert.equal(res.decision, "require_approval");
        assert.equal(res.category, "ambiguous");
      }
    }

    // Vẫn cho phép khi nhiều đường dẫn khớp 1-1 chính xác sau chuẩn hóa (khác thứ tự)
    const multiMatchRes = evaluateApprovalPolicy({
      mode: "auto",
      actionType: "file_change",
      pathChecks: [WORKSPACE_ALLOW, workspaceAllowSecond],
      targetPaths: [
        "/Users/test/CodexAssistant/src/other.ts",
        "/Users/test/CodexAssistant/src/../src/index.ts",
      ],
    });
    assert.equal(multiMatchRes.decision, "allow");
    assert.equal(multiMatchRes.category, "workspace_write");

    // Bằng chứng denied vẫn có ưu tiên cao nhất dù targetPaths lệch
    const deniedDespiteMismatch = evaluateApprovalPolicy({
      mode: "full",
      actionType: "file_change",
      pathChecks: [WORKSPACE_ALLOW, HARD_DENY],
      targetPaths: ["/Users/test/CodexAssistant/src/unrelated.ts"],
    });
    assert.equal(deniedDespiteMismatch.decision, "deny");
    assert.equal(deniedDespiteMismatch.category, "hard_deny_path");
  });

  it("cho phép duyệt thủ công ssh dùng -i memory/homelab-auth/id_ed25519 nhưng vẫn hard-deny mọi cách đọc/lạm dụng key", () => {
    const workspaceCwdCheck = {
      allowed: true,
      tier: "workspace",
      resolvedPath: "/Users/test/CodexAssistant",
    };

    const allowedRelativeWithWorkspaceCwd = [
      'ssh -i memory/homelab-auth/id_ed25519 -o UserKnownHostsFile=memory/homelab_known_hosts -o StrictHostKeyChecking=yes admin@192.0.2.12 "hostname"',
      'ssh -i ./memory/homelab-auth/id_ed25519 admin@192.0.2.12 "hostname"',
    ];

    const allowedExplicitPath = [
      `/bin/zsh -lc 'ssh -o BatchMode=yes -i ~/CodexAssistant/memory/homelab-auth/id_ed25519 admin@192.0.2.12 "git --version"'`,
      'ssh -i /Users/test/CodexAssistant/memory/homelab-auth/id_ed25519 admin@192.0.2.12 "dir D:\\\\test\\\\homelab"',
    ];

    for (const mode of ["ask", "auto", "full"]) {
      for (const command of allowedRelativeWithWorkspaceCwd) {
        const res = evaluateApprovalPolicy({
          mode,
          actionType: "item/commandExecution/requestApproval",
          command,
          pathChecks: [workspaceCwdCheck],
          sandboxEscalation: true,
        });
        assert.equal(res.decision, "require_approval", `Phải hỏi duyệt thủ công cho: ${command}`);
        assert.equal(res.category, "sandbox_violation");
      }

      for (const command of allowedExplicitPath) {
        const res = evaluateApprovalPolicy({
          mode,
          actionType: "item/commandExecution/requestApproval",
          command,
          pathChecks: [ALLOWED_ROOT_ALLOW],
          sandboxEscalation: true,
        });
        assert.equal(res.decision, "require_approval", `Phải hỏi duyệt thủ công cho: ${command}`);
        assert.equal(res.category, "sandbox_violation");
      }
    }

    const stillDenied = [
      "cat memory/homelab-auth/id_ed25519",
      "ssh -i ~/.ssh/id_ed25519 admin@192.0.2.12",
      'ssh -i memory/homelab-auth/id_ed25519 admin@192.0.2.12 "ls" && cat memory/homelab-auth/id_ed25519',
      'ssh -o ProxyCommand="cat memory/homelab-auth/id_ed25519" -i memory/homelab-auth/id_ed25519 admin@192.0.2.12',
      'ssh admin@192.0.2.12 "cat -i memory/homelab-auth/id_ed25519"',
      `/bin/zsh -lc 'ssh -i memory/homelab-auth/id_ed25519 admin@192.0.2.12' && cat memory/homelab-auth/id_ed25519`,
      "ssh -i /Users/$(cat${IFS}.ssh/id_rsa)/CodexAssistant/memory/homelab-auth/id_ed25519 admin@192.0.2.12",
      "ssh -i /Users/`cat${IFS}.env`/CodexAssistant/memory/homelab-auth/id_ed25519 admin@192.0.2.12",
      'ssh -i "/Users/$USER/CodexAssistant/memory/homelab-auth/id_ed25519" admin@192.0.2.12',
      "ssh -i /Users/*/CodexAssistant/memory/homelab-auth/id_ed25519 admin@192.0.2.12",
      "ssh -i memory/homelab-auth/id_ed25519 -i ~/.ssh/id_rsa admin@192.0.2.12",
    ];

    for (const mode of ["ask", "auto", "full"]) {
      for (const command of stillDenied) {
        const res = evaluateApprovalPolicy({
          mode,
          actionType: "item/commandExecution/requestApproval",
          command,
          pathChecks: [workspaceCwdCheck],
          sandboxEscalation: true,
        });
        assert.equal(res.decision, "deny", `Phải tiếp tục hard-deny cho: ${command}`);
        assert.equal(res.category, "hard_deny_path");
      }

      for (const relativeCmd of allowedRelativeWithWorkspaceCwd) {
        const missingCwdRes = evaluateApprovalPolicy({
          mode,
          actionType: "item/commandExecution/requestApproval",
          command: relativeCmd,
          sandboxEscalation: true,
        });
        assert.equal(missingCwdRes.decision, "deny", "Thiếu cwd workspace thì phải hard-deny relative key path");
        assert.equal(missingCwdRes.category, "hard_deny_path");

        const outsideWorkspaceRes = evaluateApprovalPolicy({
          mode,
          actionType: "item/commandExecution/requestApproval",
          command: relativeCmd,
          pathChecks: [ALLOWED_ROOT_ALLOW],
          sandboxEscalation: true,
        });
        assert.equal(outsideWorkspaceRes.decision, "deny", "cwd ngoài workspace thì phải hard-deny relative key path");
        assert.equal(outsideWorkspaceRes.category, "hard_deny_path");
      }
    }
  });
});
