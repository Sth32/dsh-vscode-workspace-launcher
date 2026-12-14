## Compatibility

- Admit DSH 0.3.x from 0.3.0-rc.1 up to, but not including, 0.4.0 prereleases. Keep the previous 0.2.x range and 0.3.0-alpha.1.
- Host admission is not verification of future 0.3.x releases. No launcher, menu, or configuration behavior changed.

## Validation

- 27 unit tests passed. Verified native installation on rc.2 and real Chromium Web on rc.2 and 0.2.2-rc.5. Updates preserve the current session and search depth; the menu opening the workspace folder and root and nested workspace files passed with a recording editor fixture.
- The versioned archive and stable asset alias are identical.

中文：放宽 DSH 0.3.x 安装范围，保留旧版支持，现有设置无需迁移。
