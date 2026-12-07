# 政治闪记

在 Windows 电脑上运行的个人记忆卡网页。支持墨墨 CSV 导入、按章节背诵和 FSRS-5 间隔复习。电脑与同一 Wi-Fi 下的手机共享电脑上的卡库。

## 运行

需要 Node.js 20.10 或更新版本。双击 `start.bat`，或在项目目录的 PowerShell 中执行：

```powershell
node server.mjs --open
```

手机使用启动窗口打印的局域网链接。电脑需要保持运行。若手机无法连接，请确认 Wi-Fi 允许设备互访，并检查 Windows 专用网络的防火墙设置。

## 导入与背诵

1. 选择墨墨导出的 UTF-8 CSV，表头为 `章节,正面,背面,卡片ID`。
2. 预览后确认。使用说明、空背面和图片占位默认跳过，可在预览前勾选纳入。图片占位仍以文字显示。
3. 选择牌组或章节开始背诵。每副牌组每天最多新学 20 张，已到期卡优先。
4. 翻面后点「忘记／模糊／认识」。忘记的卡 10 分钟后到期，其余按 FSRS-5 排期。评分保存后切回或刷新另一端，即可看到进度。

相同牌组名称下，相同的卡片 ID 会被跳过。进度存于 `data/db.json`，每天首次写入后保留快照，保留 14 天。迁移时关闭服务并复制 `data/`。该目录和真实导出文件由 Git 忽略。

FSRS-5 调度使用默认 19 个权重、90% 目标保留率及 365 天最大间隔。按钮和固定的十分钟重学步骤由本应用定义。公式参照 [FSRS 上游算法](https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm/bccece8e7888c8121784ef9d9e8022d4961baf83) 与 [ts-fsrs v4.7.1](https://github.com/open-spaced-repetition/ts-fsrs/tree/v4.7.1)。

## 验收

在项目目录的 PowerShell 中运行：

```powershell
node --test app.test.mjs
```

测试覆盖 CSV、调度、口令、重复导入、两端冲突及重启恢复，使用临时卡库。若要追加本项目的真实样本验收，运行前把 `POLITICAL_FLASH_TEST_CSV` 设为原始 CSV 的路径。
