const vscode = require('vscode');
const path = require('path');
const cp = require('child_process');
const fs = require('fs');
const { parseTestFile, subtestRunPattern, regexQuote } = require('./parseGoTableTests');

function activate(context) {
  const controller = vscode.tests.createTestController('better-go-test', 'Better Go Test');
  context.subscriptions.push(controller);

  const fileItemId = (uri) => uri.toString();

  /** @type {Map<string, string>} */
  const workspaceModuleNameCache = new Map();

  const getWorkspaceModuleNameSync = (folder) => {
    const key = folder.uri.toString();
    if (workspaceModuleNameCache.has(key)) {
      return workspaceModuleNameCache.get(key);
    }

    try {
      const goModPath = path.join(folder.uri.fsPath, 'go.mod');
      if (fs.existsSync(goModPath)) {
        const text = fs.readFileSync(goModPath, 'utf8');
        const match = text.match(/^\s*module\s+(\S+)/m);
        if (match) {
          workspaceModuleNameCache.set(key, match[1]);
          return match[1];
        }
      }
    } catch {
      // ignore
    }

    workspaceModuleNameCache.set(key, folder.name);
    return folder.name;
  };

  const getOrCreateRootItem = (folder) => {
    const id = `root:${folder.uri.toString()}`;
    let rootItem = controller.items.get(id);
    if (!rootItem) {
      const label = getWorkspaceModuleNameSync(folder);
      rootItem = controller.createTestItem(id, label, folder.uri);
      rootItem.canResolveChildren = true;
      controller.items.add(rootItem);
    }
    return rootItem;
  };

  const getOrCreateFolderItem = (folder, relativePath) => {
    const rootItem = getOrCreateRootItem(folder);
    const normalizedPath = relativePath.replace(/\\/g, '/');
    const id = `folder:${folder.uri.toString()}/${normalizedPath}`;
    
    let item = rootItem.children.get(id);
    if (!item) {
      const segmentUri = vscode.Uri.joinPath(folder.uri, normalizedPath);
      item = controller.createTestItem(id, normalizedPath, segmentUri);
      item.canResolveChildren = true;
      rootItem.children.add(item);
    }
    return item;
  };

  const getOrCreateFileItem = (uri) => {
    const id = fileItemId(uri);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      let item = controller.items.get(id);
      if (!item) {
        item = controller.createTestItem(id, path.basename(uri.fsPath), uri);
        item.canResolveChildren = true;
        controller.items.add(item);
      }
      return item;
    }

    const relativePath = path.relative(folder.uri.fsPath, path.dirname(uri.fsPath));
    if (relativePath === '' || relativePath === '.') {
      const rootItem = getOrCreateRootItem(folder);
      let item = rootItem.children.get(id);
      if (!item) {
        item = controller.createTestItem(id, path.basename(uri.fsPath), uri);
        item.canResolveChildren = true;
        rootItem.children.add(item);
      }
      return item;
    }

    const parentFolderItem = getOrCreateFolderItem(folder, relativePath);
    let item = parentFolderItem.children.get(id);
    if (!item) {
      item = controller.createTestItem(id, path.basename(uri.fsPath), uri);
      item.canResolveChildren = true;
      parentFolderItem.children.add(item);
    }
    return item;
  };

  const deleteTestItem = (uri) => {
    const id = fileItemId(uri);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      controller.items.delete(id);
      return;
    }
    const relativePath = path.relative(folder.uri.fsPath, path.dirname(uri.fsPath));
    if (relativePath === '' || relativePath === '.') {
      const rootItem = getOrCreateRootItem(folder);
      rootItem.children.delete(id);
      if (rootItem.children.size === 0) {
        controller.items.delete(rootItem.id);
      }
      return;
    }
    const parentFolderItem = getOrCreateFolderItem(folder, relativePath);
    parentFolderItem.children.delete(id);

    if (parentFolderItem.children.size === 0) {
      const rootItem = getOrCreateRootItem(folder);
      rootItem.children.delete(parentFolderItem.id);
      if (rootItem.children.size === 0) {
        controller.items.delete(rootItem.id);
      }
    }
  };

  const refreshFileTests = async (uri, token) => {
    const fileItem = getOrCreateFileItem(uri);
    if (token?.isCancellationRequested) {
      return;
    }

    const content = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(content).toString('utf8');
    const { tests } = parseTestFile(text);

    fileItem.children.replace([]);

    for (const t of tests) {
      const funcItem = controller.createTestItem(`${fileItem.id}#${t.name}`, t.name, uri);
      funcItem.canResolveChildren = t.subtests.length > 0;
      if (t.line !== undefined) {
        funcItem.range = new vscode.Range(new vscode.Position(t.line, 0), new vscode.Position(t.line, 0));
      }

      for (const st of t.subtests) {
        const subId = `${fileItem.id}#${t.name}/${st.name}`;
        const subItem = controller.createTestItem(subId, st.name, uri);
        if (st.line !== undefined) {
          subItem.range = new vscode.Range(new vscode.Position(st.line, 0), new vscode.Position(st.line, 0));
        }
        funcItem.children.add(subItem);
      }

      fileItem.children.add(funcItem);
    }
  };

  const discoverAllTests = async (token) => {
    if (!vscode.workspace.workspaceFolders?.length) {
      return;
    }

    const files = await vscode.workspace.findFiles('**/*_test.go', '**/{vendor,.git,.cache,node_modules,bin,dist}/**', undefined, token);
    for (const uri of files) {
      getOrCreateFileItem(uri);
    }
  };

  controller.resolveHandler = async (item, token) => {
    if (token?.isCancellationRequested) {
      return;
    }

    if (item?.uri && item.id === fileItemId(item.uri)) {
      await refreshFileTests(item.uri, token);
      return;
    }

    await discoverAllTests(token);
  };

  /**
   * @param {vscode.TestItem[]} queue
   */
  const buildRunPlan = async (queue, token) => {
    /** @type {Map<string, { wholeFile: boolean, patterns: Set<string> }>} */
    const byFile = new Map();

    for (const test of queue) {
      if (!test.uri) {
        continue;
      }
      const key = test.uri.toString();
      if (!byFile.has(key)) {
        byFile.set(key, { wholeFile: false, patterns: new Set() });
      }
      const entry = byFile.get(key);
      const spec = parseTestItemSpec(test.id, test.uri);
      if (spec.kind === 'file') {
        entry.wholeFile = true;
      } else {
        const pat = runPatternFromSpec(spec);
        if (pat) {
          entry.patterns.add(pat);
        }
      }
    }

    /** @type {{ uri: vscode.Uri, runPattern: string | null, items: vscode.TestItem[] }[]} */
    const tasks = [];

    for (const [uriStr, entry] of byFile) {
      if (token.isCancellationRequested) {
        break;
      }

      let runPattern = null;

      if (entry.wholeFile) {
        const names = await collectTestNames(vscode.Uri.parse(uriStr));
        runPattern = names.length ? mergeRunPatterns(names.map((n) => `^${regexQuote(n)}$`)) : null;
      } else {
        runPattern = mergeRunPatterns([...entry.patterns]);
      }

      tasks.push({
        uri: vscode.Uri.parse(uriStr),
        runPattern,
        items: queue.filter((t) => t.uri?.toString() === uriStr)
      });
    }

    return tasks;
  };

  const runHandler = async (request, token) => {
    const run = controller.createTestRun(request);
    const queue = [];

    if (request.include?.length) {
      request.include.forEach((test) => queue.push(test));
    } else {
      controller.items.forEach((test) => queue.push(test));
    }

    const expandedQueue = [];
    const visit = (item) => {
      if (item.id.startsWith('folder:') || item.id.startsWith('root:')) {
        item.children.forEach(visit);
      } else {
        expandedQueue.push(item);
      }
    };
    queue.forEach(visit);

    expandedQueue.forEach((test) => run.enqueued(test));

    const tasks = await buildRunPlan(expandedQueue, token);

    for (const task of tasks) {
      if (token.isCancellationRequested) {
        for (const t of task.items) {
          run.skipped(t);
        }
        continue;
      }

      const fileItem = getOrCreateFileItem(task.uri);

      await runTestTargets({
        uri: task.uri,
        fileItem,
        runPattern: task.runPattern,
        items: task.items,
        run,
        token
      });
    }

    run.end();
  };

  const debugHandler = async (request, token) => {
    const run = controller.createTestRun(request);
    const queue = [];

    if (request.include?.length) {
      request.include.forEach((test) => queue.push(test));
    } else {
      controller.items.forEach((test) => queue.push(test));
    }

    const expandedQueue = [];
    const visit = (item) => {
      if (item.id.startsWith('folder:') || item.id.startsWith('root:')) {
        item.children.forEach(visit);
      } else {
        expandedQueue.push(item);
      }
    };
    queue.forEach(visit);

    expandedQueue.forEach((test) => run.enqueued(test));

    const tasks = await buildRunPlan(expandedQueue, token);

    for (const task of tasks) {
      if (token.isCancellationRequested) {
        for (const t of task.items) {
          run.skipped(t);
        }
        continue;
      }

      const allItems = [];
      for (const item of task.items) {
        allItems.push(item);
        allItems.push(...collectDescendants(item));
      }

      for (const t of allItems) {
        run.started(t);
      }

      const folder = vscode.workspace.getWorkspaceFolder(task.uri);
      const program = path.dirname(task.uri.fsPath);
      const args = [];
      if (task.runPattern) {
        args.push('-test.run', task.runPattern);
      }

      try {
        const sessionStarted = await vscode.debug.startDebugging(folder, {
          name: `Debug: ${path.basename(task.uri.fsPath)}`,
          type: 'go',
          request: 'launch',
          mode: 'test',
          program: program,
          args: args
        });

        if (sessionStarted) {
          const listener = vscode.debug.onDidTerminateDebugSession((session) => {
            if (session.name.startsWith(`Debug: ${path.basename(task.uri.fsPath)}`)) {
              listener.dispose();
              for (const t of allItems) {
                run.passed(t);
              }
              run.end();
            }
          });
          context.subscriptions.push(listener);
        } else {
          for (const t of allItems) {
            run.failed(t, new vscode.TestMessage('Failed to start debugging session.'));
          }
          run.end();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        for (const t of allItems) {
          run.failed(t, new vscode.TestMessage(message));
        }
        run.end();
      }
    }
  };

  const runProfile = controller.createRunProfile(
    'Run Go Test File',
    vscode.TestRunProfileKind.Run,
    runHandler,
    true
  );
  context.subscriptions.push(runProfile);

  const debugProfile = controller.createRunProfile(
    'Debug Go Test File',
    vscode.TestRunProfileKind.Debug,
    debugHandler,
    true
  );
  context.subscriptions.push(debugProfile);

  const watcher = vscode.workspace.createFileSystemWatcher('**/*_test.go');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((uri) => getOrCreateFileItem(uri)),
    watcher.onDidChange(async (uri) => {
      const item = getOrCreateFileItem(uri);
      if (item) {
        try {
          await refreshFileTests(uri, undefined);
        } catch {
          /* ignore refresh errors */
        }
      }
    }),
    watcher.onDidDelete((uri) => deleteTestItem(uri))
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(async (editor) => {
      if (editor && editor.document.uri.fsPath.endsWith('_test.go')) {
        try {
          await refreshFileTests(editor.document.uri, undefined);
        } catch {
          /* ignore */
        }
      }
    })
  );

  const disposable = vscode.commands.registerCommand(
    'better-go-test.runTestFile',
    async (uri) => {
      const targetUri = uri?.fsPath
        ? uri
        : vscode.window.activeTextEditor?.document?.uri;

      if (!targetUri || !targetUri.fsPath) {
        vscode.window.showErrorMessage('Nenhum arquivo foi selecionado.');
        return;
      }

      const fileName = path.basename(targetUri.fsPath);

      if (!fileName.endsWith('_test.go')) {
        vscode.window.showErrorMessage(`O arquivo selecionado (${fileName}) não termina com _test.go.`);
        return;
      }

      const testItem = getOrCreateFileItem(targetUri);
      await refreshFileTests(targetUri, undefined);
      const request = new vscode.TestRunRequest([testItem]);

      const cts = new vscode.CancellationTokenSource();
      try {
        await runHandler(request, cts.token);
      } finally {
        cts.dispose();
      }
    }
  );

  const debugDisposable = vscode.commands.registerCommand(
    'better-go-test.debugTestFile',
    async (uri) => {
      const targetUri = uri?.fsPath
        ? uri
        : vscode.window.activeTextEditor?.document?.uri;

      if (!targetUri || !targetUri.fsPath) {
        vscode.window.showErrorMessage('Nenhum arquivo foi selecionado.');
        return;
      }

      const fileName = path.basename(targetUri.fsPath);

      if (!fileName.endsWith('_test.go')) {
        vscode.window.showErrorMessage(`O arquivo selecionado (${fileName}) não termina com _test.go.`);
        return;
      }

      const testItem = getOrCreateFileItem(targetUri);
      await refreshFileTests(targetUri, undefined);
      const request = new vscode.TestRunRequest([testItem]);

      const cts = new vscode.CancellationTokenSource();
      try {
        await debugHandler(request, cts.token);
      } finally {
        cts.dispose();
      }
    }
  );

  context.subscriptions.push(disposable, debugDisposable);

  discoverAllTests(new vscode.CancellationTokenSource().token);
}

/**
 * @param {string} id
 * @param {vscode.Uri} uri
 */
function parseTestItemSpec(id, uri) {
  const prefix = `${uri.toString()}#`;
  if (!id.startsWith(prefix)) {
    return { kind: 'file' };
  }
  const rest = id.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash === -1) {
    return { kind: 'func', testName: rest };
  }
  return {
    kind: 'sub',
    testName: rest.slice(0, slash),
    subName: rest.slice(slash + 1)
  };
}

function runPatternFromSpec(spec) {
  if (spec.kind === 'file') {
    return null;
  }
  if (spec.kind === 'func') {
    return `^${regexQuote(spec.testName)}$`;
  }
  return subtestRunPattern(spec.testName, spec.subName);
}

function mergeRunPatterns(patterns) {
  if (!patterns.length) {
    return null;
  }
  if (patterns.length === 1) {
    return patterns[0];
  }
  return `^(?:${patterns.join('|')})$`;
}

function collectDescendants(item) {
  const list = [];
  item.children.forEach((child) => {
    list.push(child);
    list.push(...collectDescendants(child));
  });
  return list;
}

async function runTestTargets({ uri, fileItem, runPattern, items, run, token }) {
  const allItems = [];
  for (const item of items) {
    allItems.push(item);
    allItems.push(...collectDescendants(item));
  }

  for (const t of allItems) {
    run.started(t);
  }

  try {
    const result = await executeGoTest(uri, token, { runPattern });

    if (result.output) {
      const outTarget = fileItem ?? items[0];
      if (outTarget) {
        run.appendOutput(result.output, undefined, outTarget);
      }
    }

    const ok = result.success;
    for (const t of allItems) {
      if (ok) {
        run.passed(t, result.duration);
      } else {
        run.failed(t, new vscode.TestMessage(result.output || result.message || 'go test failed'), result.duration);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const t of allItems) {
      run.failed(t, new vscode.TestMessage(message));
    }
  }
}

async function collectTestNames(uri) {
  try {
    const content = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(content).toString('utf8');
    const { tests } = parseTestFile(text);
    return tests.map((t) => t.name);
  } catch {
    return [];
  }
}

function executeGoTest(uri, token, options = {}) {
  const { runPattern, testNames } = options;
  return new Promise((resolve) => {
    const cwd = path.dirname(uri.fsPath);
    const args = ['test', '-v'];

    if (runPattern) {
      args.push('-run', runPattern);
    } else if (testNames?.length) {
      const regex = `^(${testNames.map(regexQuote).join('|')})$`;
      args.push('-run', regex);
    }

    const start = Date.now();
    let output = '';
    let finished = false;

    const child = cp.spawn('go', args, { cwd });

    const collect = (data) => {
      output += data.toString();
    };

    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    child.on('error', (err) => {
      output += `${err.message}\n`;
      if (!finished) {
        finished = true;
        resolve({
          success: false,
          output,
          duration: Date.now() - start
        });
      }
    });

    token.onCancellationRequested(() => {
      child.kill();
    });

    child.on('close', (code) => {
      if (finished) {
        return;
      }

      finished = true;
      resolve({
        success: code === 0,
        output,
        duration: Date.now() - start
      });
    });
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
