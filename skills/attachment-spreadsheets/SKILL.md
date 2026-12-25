---
name: attachment-spreadsheets
description: 只读分析聊天中的 Excel、CSV、TSV 附件，定位跨表数据，筛选、统计和转换可见行。
---

# Excel 和 CSV 附件核对

按附件目录可用的操作读取表格。支持 table 时优先批量查询，否则检索正文。跨表时核对各表的表头、行号和单位。保留前导零，区分空值、错误值与零，公式结果以文件保存的值为准。

仅在已授权的文件编程会话中，使用 load_workspace_dependencies 查询依赖，用 run_file_program 处理获准输入。可用 openpyxl、XlsxWriter，按需通过 load_workspace_dependencies 加载内置 pandas。区分隐藏行、公式和缓存值，复核行数、类型与单位。输出静态值并重开比对。不要用 shell 绕过权限。
