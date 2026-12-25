---
name: attachment-presentations
description: 只读分析聊天中的演示文稿，按幻灯片定位要点、顺序、图表与证据。
---

# PPT 附件核对

按幻灯片顺序核对标题、正文和表格。区分幻灯片页码与图片序号。需要判断配图时查看对应图片，不能从文字和单张配图推断整页版式。

仅在已授权的文件编程会话中，使用 load_workspace_dependencies 查询依赖，用 run_file_program 处理获准输入。可用 python-pptx 核对幻灯片顺序、备注、图形与文本。生成后重开核对页数和内容，未渲染时说明版式未核验。不要用 shell 绕过权限。
