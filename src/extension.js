const vscode = require('vscode');
const path = require('path');

function activate(context) {
  const disposable = vscode.commands.registerCommand(
    'better-go-test.runTestFile',
    (uri) => {
      if (!uri || !uri.fsPath) {
        vscode.window.showErrorMessage('Nenhum arquivo foi selecionado.');
        return;
      }

      const filePath = uri.fsPath;
      const fileName = path.basename(filePath);

      if (!fileName.endsWith('_test.go')) {
        vscode.window.showErrorMessage(`O arquivo selecionado (${fileName}) não termina com _test.go.`);
        return;
      }

      const dir = path.dirname(filePath);

      const terminalName = 'Better Go Test';
      let terminal = vscode.window.terminals.find((t) => t.name === terminalName);

      if (!terminal) {
        terminal = vscode.window.createTerminal({ name: terminalName, cwd: dir });
      }

      terminal.show(true);

      const cmd = `go test ./${fileName}`;
      terminal.sendText(cmd);

      vscode.window.showInformationMessage(`Running go test for '${fileName}'...`);
    }
  );

  context.subscriptions.push(disposable);
}

function deactivate() {}

module.exports = { activate, deactivate };
