# Untranslated Strings Finder

A Visual Studio Code extension that scans WordPress theme PHP files for hardcoded strings that are not wrapped in WordPress i18n translation functions.

## Features

- Scans all `.php` files in the open workspace
- Detects text in HTML nodes and `echo`/`print` statements that is not wrapped in `__()`, `_e()`, `esc_html__()`, and other WP i18n functions
- Smart heuristics skip CSS classes, URLs, slugs, option keys, ACF field names (`get_field()`), and other non-visible strings
- Sidebar tree view grouped by file, with click-to-navigate to the exact line
- Hide individual false positives — hidden entries persist across restarts
- Toggle visibility of hidden entries at any time

## Usage

1. Open a WordPress theme folder in VS Code
2. Click the **Untranslated Strings Finder** icon in the Activity Bar
3. Click the **▶ Scan** button to run a scan
4. Click any string in the tree to jump to it in the editor
5. Right-click (or hover) a string entry → **Hide This String** to dismiss false positives

## Settings

| Setting | Default | Description |
|---|---|---|
| `untranslatedStringsFinder.excludePatterns` | `["**/node_modules/**", "**/vendor/**", "**/.git/**", "**/functions.php", "**/functions/**"]` | Glob patterns for files/folders to skip |
| `untranslatedStringsFinder.minStringLength` | `2` | Minimum string length to flag |
