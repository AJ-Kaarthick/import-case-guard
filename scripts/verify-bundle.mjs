import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const currentFile = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(currentFile), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const defaultBundlePath = path.join(repoRoot, 'dist', 'extension.js');
const defaultVsixPath = path.join(repoRoot, `${pkg.name}-${pkg.version}.vsix`);
const mockVscodePath = path.join(repoRoot, 'test', 'mocks', 'vscode', 'index.js');

/**
 * Verifies a compiled extension bundle in a clean, isolated temporary directory
 * with no node_modules accessible and only Node built-ins + mocked vscode allowed.
 */
export function verifyBundle(bundlePath = defaultBundlePath) {
  if (!fs.existsSync(bundlePath)) {
    throw new Error(`Bundle not found at ${bundlePath}`);
  }

  const content = fs.readFileSync(bundlePath, 'utf8');
  if (!content.trim()) {
    throw new Error(`Bundle is empty at ${bundlePath}`);
  }

  // Static check: catch unbundled jsonc-parser internal relative requires or package leaks
  if (/["']\.\/impl\/[^"']+["']/.test(content)) {
    throw new Error(`Bundle at ${bundlePath} contains unresolved ./impl/* require reference`);
  }
  if (/require\(["']jsonc-parser["']\)/.test(content)) {
    throw new Error(`Bundle at ${bundlePath} contains external require("jsonc-parser")`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-bundle-verify-'));
  try {
    const isolatedBundle = path.join(tempDir, 'extension.js');
    fs.copyFileSync(bundlePath, isolatedBundle);

    const workspaceDir = path.join(tempDir, 'workspace');
    const srcDir = path.join(workspaceDir, 'src');
    const compDir = path.join(srcDir, 'Components');
    fs.mkdirSync(compDir, { recursive: true });
    fs.writeFileSync(path.join(compDir, 'Button.tsx'), 'export const Button = () => null;\n');
    fs.writeFileSync(
      path.join(workspaceDir, 'tsconfig.json'),
      `{\n  // JSONC comment should be parsed by inlined jsonc-parser\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": {\n      "@/*": ["src/*"],\n    },\n  },\n}\n`
    );
    const importerPath = path.join(srcDir, 'index.ts');
    const importerText = 'import Button from "@/components/button";\n';
    fs.writeFileSync(importerPath, importerText);

    const runnerScript = `
      const assert = require('assert');
      const Module = require('module');
      const path = require('path');

      const bundleFile = process.env.ICG_BUNDLE_PATH;
      const mockVscodeFile = process.env.ICG_MOCK_VSCODE_PATH;
      const workspaceDir = process.env.ICG_WORKSPACE_DIR;
      const importerPath = process.env.ICG_IMPORTER_PATH;
      const importerText = process.env.ICG_IMPORTER_TEXT;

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
        throw new Error('Unexpected runtime dependency required by bundle: ' + request);
      };

      let ext;
      try {
        ext = require(bundleFile);
      } finally {
        Module._load = originalLoad;
      }

      assert.strictEqual(typeof ext.activate, 'function', 'Bundle must export activate function');
      assert.strictEqual(typeof ext.deactivate, 'function', 'Bundle must export deactivate function');

      // Exercise activate() with mocked VS Code APIs and JSONC tsconfig alias scanning
      const doc = {
        uri: mockVscode.Uri.file(importerPath),
        languageId: 'typescript',
        isClosed: false,
        getText: (range) => {
          if (!range) return importerText;
          const lines = importerText.split('\\n');
          const line = lines[range.start.line] || '';
          return line.slice(range.start.character, range.end.character);
        },
      };

      mockVscode.workspace._resetAll();
      mockVscode.workspace.workspaceFolders = [{ uri: mockVscode.Uri.file(workspaceDir), name: 'ws', index: 0 }];
      mockVscode.workspace.textDocuments = [doc];
      mockVscode.window.visibleTextEditors = [{ document: doc }];
      mockVscode.window.activeTextEditor = { document: doc };

      const context = { subscriptions: [] };
      ext.activate(context);

      try {
        assert.ok(context.subscriptions.length > 0, 'activate() should register subscriptions');
        // Execute the registered scanCurrentFile command to verify JSONC alias parsing inside the bundle
        mockVscode.commands.executeCommand('import-case-guard.scanCurrentFile');
        assert.ok(
          typeof mockVscode.window.lastWarningMessage === 'string' &&
            mockVscode.window.lastWarningMessage.includes('1 import path casing mismatch'),
          'Expected activated bundle to detect JSONC alias mismatch, got: ' + mockVscode.window.lastWarningMessage
        );
      } finally {
        for (const sub of context.subscriptions) {
          if (sub && typeof sub.dispose === 'function') {
            sub.dispose();
          }
        }
        ext.deactivate();
      }
    `;

    execFileSync(process.execPath, ['-e', runnerScript], {
      cwd: tempDir,
      env: {
        ...process.env,
        ICG_BUNDLE_PATH: isolatedBundle,
        ICG_MOCK_VSCODE_PATH: mockVscodePath,
        ICG_WORKSPACE_DIR: workspaceDir,
        ICG_IMPORTER_PATH: importerPath,
        ICG_IMPORTER_TEXT: importerText,
      },
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Lists files inside a VSIX archive using unzip.
 */
export function listVsixEntries(vsixPath = defaultVsixPath) {
  if (!fs.existsSync(vsixPath)) {
    throw new Error(`VSIX not found at ${vsixPath}`);
  }
  const output = execFileSync('unzip', ['-Z1', vsixPath], { encoding: 'utf8' });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Verifies the packaged VSIX contents and extracts extension/dist/extension.js
 * into a temporary directory to confirm it loads and activates cleanly.
 */
export function verifyVsix(vsixPath = defaultVsixPath) {
  const entries = listVsixEntries(vsixPath);
  const lowerSet = new Set(entries.map((e) => e.toLowerCase()));

  const requiredExact = [
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/dist/extension.js',
    'extension/media/icon.png',
    'extension/media/overview.png',
    'extension/media/quick-fix-preview.png',
    'extension/media/bulk-review-preview.png',
  ];
  for (const req of requiredExact) {
    if (!entries.includes(req)) {
      throw new Error(`VSIX missing required entry: ${req}`);
    }
  }

  for (const reqLower of ['extension/readme.md', 'extension/changelog.md']) {
    if (!lowerSet.has(reqLower)) {
      throw new Error(`VSIX missing required documentation entry: ${reqLower}`);
    }
  }

  const forbiddenPrefixes = [
    'extension/src/',
    'extension/test/',
    'extension/node_modules/',
    'extension/scripts/',
    'extension/dist-test/',
  ];
  for (const entry of entries) {
    for (const prefix of forbiddenPrefixes) {
      if (entry.startsWith(prefix)) {
        throw new Error(`VSIX contains forbidden dev/test/node_modules entry: ${entry}`);
      }
    }
  }

  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icg-vsix-verify-'));
  try {
    execFileSync('unzip', ['-qq', '-o', vsixPath, 'extension/dist/extension.js', '-d', extractDir], {
      stdio: 'pipe',
    });
    const extractedBundle = path.join(extractDir, 'extension', 'dist', 'extension.js');
    verifyBundle(extractedBundle);
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile);
if (invokedDirectly) {
  const isVsix = process.argv.includes('--vsix');
  if (isVsix) {
    verifyVsix(defaultVsixPath);
    console.log(`VSIX smoke verification passed: ${defaultVsixPath}`);
  } else {
    verifyBundle(defaultBundlePath);
    console.log(`Bundle smoke verification passed: ${defaultBundlePath}`);
  }
}
