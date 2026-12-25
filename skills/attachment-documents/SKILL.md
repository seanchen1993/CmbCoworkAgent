---
name: attachment-documents
description: 只读分析聊天中的 Word、RTF 文档，核对标题、正文、表格、题注与配图。
---

# Word 附件核对

按标题、段落或表格定位正文。查图用 structure 核对题注与对象顺序。wordImages 的 formatCounts 统计图片对象，不等于正式图号数量。textOnly 只含文字。需要判断画面时按图查看，不能用题注代替。EMF 仅核对实际提供的可见区域。

仅在已授权的文件编程会话中，使用 load_workspace_dependencies 查询依赖，用 run_file_program 处理获准输入。用 python-docx 和 lxml 核对段落、表格与关系引用，注意页眉、修订及图片。生成时重开逐段核对，无法判断分页时说明。不要用 shell 绕过权限。
