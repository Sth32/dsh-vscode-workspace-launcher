## DSH VS Code Workspace Launcher v0.1.7

This stable plugin release retains its 0.2.x host range and adds explicit admission for DSH `0.3.0-alpha.1` and `0.3.0-rc.1`. It does not grant compatibility to other 0.3 builds. No runtime code, user settings or menu behavior changed from v0.1.6.

- 27 unit tests passed.
- Browser acceptance with official DSH Web: upgraded the market-pinned v0.1.4 package on `0.2.2-rc.5`, upgraded v0.1.6 from `0.2.3-alpha.4` to `0.3.0-rc.1`, and clean-installed v0.1.7 on `0.3.0-rc.1`. Existing session IDs and nondefault search depth survived upgrades and restart; the native Open in App menu remained, and folder, root workspace, and nested workspace launches passed using a test editor.
- SHA-256: `fc000d607b1af636b2e97c72c441fdcb8326172e13c793e6596a3fde11554741`.

保留现有 0.2.x 兼容范围，明确支持已验证的两个 0.3 预览宿主。不改菜单、扫描、打开逻辑或配置格式。在 DSH Web 验证旧市场包升级、跨宿主升级、全新安装和重启。
