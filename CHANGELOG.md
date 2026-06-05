# Changelog

All notable changes to the **Better Go Test** extension will be documented in this file.

## [0.0.5] - 2026-06-05
### Added
- **VS Code Testing API Integration**: Discovers and lists all `_test.go` files and tests in the native Test Explorer.
- **Table-Driven Test Parser**: Parses Go test files to extract individual test functions and nested subtests (declared with `t.Run`).
- **Gutter Play/Debug Buttons**: Added range support so that green execute/debug markers appear directly in the editor margin next to the test functions and struct literal test cases.
- **Editor Title Menu Button**: Added a play button directly to the editor's tab bar (title bar) to execute the active test file with one click.
- **Background Execution**: Runs tests via child processes instead of dumping commands in a terminal, reporting results dynamically inside VS Code's test panel.

## [0.0.1]
- **Initial Release**: Added the `better-go-test.runTestFile` command to run the selected `_test.go` file inside a VS Code terminal via the Explorer context menu.
