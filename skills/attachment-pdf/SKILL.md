---
name: attachment-pdf
description: 只读核对聊天中的 PDF，按文件页序查阅文字、扫描件和版式。
---

# PDF 附件核对

按文件页序定位，注意印刷页码可能不同。查找内容先检索，按页核对上下文。扫描页、版面或表格需要查看页面时，使用可用的读图工具。无文字不代表空白。仅确认能否阅读时，核实代表页即可，避免复述无关的个人信息。

仅在已授权的文件编程会话中，使用 load_workspace_dependencies 查询依赖，用 run_file_program 处理获准输入。可使用 pypdf、pdfplumber 和 pypdfium2，区分文字层与页面像素。扫描件无文字时说明覆盖范围，不把空文本当作空白页。不要用 shell 绕过权限。
