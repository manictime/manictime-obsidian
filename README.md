# ManicTime

ManicTime is an open source Obsidian plugin, which sends path of active file to locally installed ManicTime client.

The plugin needs ManicTime 2027.1 or later. It reads ManicTime's public key from the user's local application data folder:

- Windows: `%LOCALAPPDATA%\ManicTime\PluginPairing\public-key`
- macOS: `~/Library/Application Support/ManicTime/PluginPairing/public-key`
- Linux: `$XDG_DATA_HOME/manictime/PluginPairing/public-key`, which is `~/.local/share/manictime/PluginPairing/public-key` when `XDG_DATA_HOME` isn't set

The plugin sends the path only to a ManicTime that proves this key, and it encrypts the path. Without the file, the plugin sends nothing. A sandboxed build, such as a Flatpak or Snap build on Linux, can't read the file, so it sends nothing.

## Installation

1. Inside Obsidian, click `Settings` → `Community Plugins` → `Browse`.

2. Search for `manictime`, click on the ManicTime plugin.

3. Click the `Install` button.

4. Click the `Enable` button.

5. Use Obsidian and your active file will be displayed on your [ManicTime client](https://manictime.com)