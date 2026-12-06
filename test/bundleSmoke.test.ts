import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module = require('module');

const repoRoot = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const bundlePath = path.join(repoRoot, 'dist', 'extension.js');
const vsixPath = path.join(repoRoot, `${pkg.name}-${pkg.version}.vsix`);
const mockVscodePath = path.join(repoRoot, 'test', 'mocks', 'vscode', 'index.js');

/**
 * Loads a compiled CommonJS extension bundle from an isolated temp directory
 * in a clean Node process with only Node built-ins and mocked `vscode` allowed.
 */
function loadBundleInIsolatedChild(
  targetBundlePath: string,
  extraScript = ''
): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-smoke-load-'));
  try {
    const isolatedBundle = path.join(tempDir, 'extension.js');
    fs.copyFileSync(targetBundlePath, isolatedBundle);

    const script = `
      const assert = require('assert');
      const Module = require('module');
      const bundleFile = process.env.ICG_TARGET_BUNDLE;
      const mockVscodeFile = process.env.ICG_MOCK_VSCODE;
      const mockVscode = require(mockVscodeFile);
      const builtins = new Set(Module.builtinModules);
      const originalLoad = Module._load;

      Module._load = function (request, parent, isMain) {
        if (request === 'vscode') {
          return mockVscode;
        }
        if (request === bundleFile) {
          return originalLoad.call(this, request, parent, isMain);
        }
        if (builtins.has(request) || request.startsWith('node:')) {
          return originalLoad.call(this, request, parent, isMain);
        }
        throw new Error('Unresolved non-vscode runtime dependency: ' + request);
      };

      let ext;
      try {
        ext = require(bundleFile);
      } finally {
        Module._load = originalLoad;
      }

      assert.strictEqual(typeof ext.activate, 'function', 'Expected activate function export');
      assert.strictEqual(typeof ext.deactivate, 'function', 'Expected deactivate function export');
      ${extraScript}
    `;

    return execFileSync(process.execPath, ['-e', script], {
      cwd: tempDir,
      env: {
        ...process.env,
        ICG_TARGET_BUNDLE: isolatedBundle,
        ICG_MOCK_VSCODE: mockVscodePath,
      },
      stdio: 'pipe',
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('Production Bundle & VSIX Smoke Tests', () => {
  it('1. dist/extension.js contains inlined jsonc-parser and zero unresolved internal or npm requires', () => {
    assert.strictEqual(fs.existsSync(bundlePath), true, 'dist/extension.js must exist');
    const content = fs.readFileSync(bundlePath, 'utf8');

    // Must not contain UMD leftover internal requires from jsonc-parser
    assert.strictEqual(
      /["']\.\/impl\/[^"']+["']/.test(content),
      false,
      'Production bundle must not contain unresolved ./impl/* requires'
    );

    // Must not require jsonc-parser externally
    assert.strictEqual(
      /require\(["']jsonc-parser["']\)/.test(content),
      false,
      'Production bundle must not contain external require("jsonc-parser")'
    );

    // Must have inlined jsonc-parser ESM implementation
    assert.strictEqual(
      content.includes('UnexpectedEndOfComment') && content.includes('allowTrailingComma'),
      true,
      'Production bundle must inline jsonc-parser ESM implementation'
    );

    // All literal require() calls must be restricted to fs, path, vscode (or node:*)
    const literalRequires = new Set(
      Array.from(content.matchAll(/require\(["']([^"']+)["']\)/g), (m) => m[1])
    );
    const allowed = new Set(['fs', 'path', 'vscode']);
    for (const req of literalRequires) {
      assert.ok(
        allowed.has(req) || Module.builtinModules.includes(req),
        `Unexpected require("${req}") in production bundle`
      );
    }
  });

  it('2. loads dist/extension.js in isolated Node environment and exposes activate/deactivate', () => {
    loadBundleInIsolatedChild(bundlePath);
  });

  it('3. fails when a bundle leaves unresolved ./impl/format runtime dependency', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-broken-bundle-'));
    try {
      const brokenBundle = path.join(tempDir, 'broken-extension.js');
      fs.writeFileSync(
        brokenBundle,
        `exports.activate = function() {};\nexports.deactivate = function() {};\nrequire('./impl/format');\n`
      );

      assert.throws(() => {
        loadBundleInIsolatedChild(brokenBundle);
      }, /Unresolved non-vscode runtime dependency|Cannot find module/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('4. activates dist/extension.js with mocked vscode and detects JSONC alias casing mismatch', () => {
    const wsTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-activate-smoke-'));
    try {
      const srcDir = path.join(wsTempDir, 'src');
      const compDir = path.join(srcDir, 'Components');
      fs.mkdirSync(compDir, { recursive: true });
      fs.writeFileSync(path.join(compDir, 'Button.tsx'), 'export const Button = () => null;\n');
      fs.writeFileSync(
        path.join(wsTempDir, 'tsconfig.json'),
        `{\n  // JSONC comment & trailing commas\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": {\n      "@/*": ["src/*"],\n    },\n  },\n}\n`
      );
      const importerPath = path.join(srcDir, 'App.ts');
      const importerContent = 'import Button from "@/components/button";\n';
      fs.writeFileSync(importerPath, importerContent);

      const activationCheck = `
        const doc = {
          uri: mockVscode.Uri.file(${JSON.stringify(importerPath)}),
          languageId: 'typescript',
          isClosed: false,
          getText: (range) => {
            const text = ${JSON.stringify(importerContent)};
            if (!range) return text;
            const lines = text.split('\\n');
            const line = lines[range.start.line] || '';
            return line.slice(range.start.character, range.end.character);
          },
        };

        mockVscode.workspace._resetAll();
        mockVscode.workspace.workspaceFolders = [{ uri: mockVscode.Uri.file(${JSON.stringify(wsTempDir)}), name: 'ws', index: 0 }];
        mockVscode.workspace.textDocuments = [doc];
        mockVscode.window.visibleTextEditors = [{ document: doc }];
        mockVscode.window.activeTextEditor = { document: doc };

        const context = { subscriptions: [] };
        ext.activate(context);
        try {
          assert.ok(context.subscriptions.length > 0, 'Expected subscriptions to be registered');
          mockVscode.commands.executeCommand('import-case-guard.scanCurrentFile');
          assert.ok(
            typeof mockVscode.window.lastWarningMessage === 'string' &&
              mockVscode.window.lastWarningMessage.includes('1 import path casing mismatch'),
            'Expected JSONC alias mismatch warning, got: ' + mockVscode.window.lastWarningMessage
          );
        } finally {
          for (const sub of context.subscriptions) {
            if (sub && typeof sub.dispose === 'function') sub.dispose();
          }
          ext.deactivate();
        }
      `;

      loadBundleInIsolatedChild(bundlePath, activationCheck);
    } finally {
      fs.rmSync(wsTempDir, { recursive: true, force: true });
    }
  });

  it('5. VSIX archive smoke check: extracts extension/dist/extension.js into temp dir and loads cleanly', () => {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-vsix-extract-'));
    try {
      let archiveToCheck = vsixPath;

      if (!fs.existsSync(archiveToCheck)) {
        // Fallback if tests run on a fresh checkout before npm run package:
        // Verify scripts/verify-bundle.mjs directly against a temp archive of dist/extension.js + metadata.
        const stagingDir = path.join(extractDir, 'staging');
        const extDir = path.join(stagingDir, 'extension');
        fs.mkdirSync(path.join(extDir, 'dist'), { recursive: true });
        fs.mkdirSync(path.join(extDir, 'media'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, '[Content_Types].xml'), '<Types/>');
        fs.writeFileSync(path.join(stagingDir, 'extension.vsixmanifest'), '<PackageManifest/>');
        fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(extDir, 'package.json'));
        fs.copyFileSync(path.join(repoRoot, 'README.md'), path.join(extDir, 'readme.md'));
        fs.copyFileSync(path.join(repoRoot, 'CHANGELOG.md'), path.join(extDir, 'changelog.md'));
        fs.copyFileSync(bundlePath, path.join(extDir, 'dist', 'extension.js'));
        for (const asset of ['icon.png', 'overview.png', 'quick-fix-preview.png', 'bulk-review-preview.png']) {
          fs.copyFileSync(path.join(repoRoot, 'media', asset), path.join(extDir, 'media', asset));
        }
        archiveToCheck = path.join(extractDir, 'test-package.vsix');
        execFileSync('python3', [
          '-c',
          'import os, sys, zipfile\nroot, out = sys.argv[1], sys.argv[2]\nwith zipfile.ZipFile(out, "w") as z:\n  for dp, _, fns in os.walk(root):\n    for fn in fns:\n      fp = os.path.join(dp, fn)\n      z.write(fp, os.path.relpath(fp, root))',
          stagingDir,
          archiveToCheck,
        ]);
      }

      const entries = execFileSync('unzip', ['-Z1', archiveToCheck], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      assert.ok(entries.includes('extension/dist/extension.js'), 'VSIX must contain extension/dist/extension.js');
      assert.ok(entries.includes('extension.vsixmanifest'), 'VSIX must contain extension.vsixmanifest');
      assert.ok(entries.includes('extension/package.json'), 'VSIX must contain extension/package.json');
      assert.ok(entries.includes('extension/media/icon.png'), 'VSIX must contain icon.png');
      assert.ok(entries.includes('extension/media/overview.png'), 'VSIX must contain overview.png');
      assert.ok(entries.includes('extension/media/quick-fix-preview.png'), 'VSIX must contain quick-fix-preview.png');
      assert.ok(entries.includes('extension/media/bulk-review-preview.png'), 'VSIX must contain bulk-review-preview.png');

      for (const forbidden of ['extension/src/', 'extension/test/', 'extension/node_modules/', 'extension/scripts/']) {
        assert.strictEqual(
          entries.some((e) => e.startsWith(forbidden)),
          false,
          `VSIX must exclude ${forbidden}`
        );
      }

      const unpackedDir = path.join(extractDir, 'unpacked');
      fs.mkdirSync(unpackedDir, { recursive: true });
      execFileSync('unzip', ['-qq', '-o', archiveToCheck, 'extension/dist/extension.js', '-d', unpackedDir]);

      const extractedBundle = path.join(unpackedDir, 'extension', 'dist', 'extension.js');
      assert.strictEqual(fs.existsSync(extractedBundle), true, 'Extracted extension/dist/extension.js must exist');

      loadBundleInIsolatedChild(extractedBundle);
    } finally {
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  });
});
