# On a Windows test machine with desktop Office installed, supply an empty output path.
param([Parameter(Mandatory)][string] $OutputDir)
$ErrorActionPreference = 'Stop'
if (Get-Process -Name WINWORD,POWERPNT,EXCEL -ErrorAction SilentlyContinue) {
  throw 'Use a machine with no running Office instances. Do not interrupt an existing session.'
}
$root = (New-Item -ItemType Directory -Path $OutputDir).FullName
$folder = (New-Item -ItemType Directory -Path (Join-Path $root 'files')).FullName
$expected = @{}
function New-FormatValues([string]$name) {
  $record = @{head='HEAD_'+(Get-Random -Minimum 100000 -Maximum 1000000)
    mid='MID_'+(Get-Random -Minimum 100000 -Maximum 1000000)
    tail='TAIL_'+(Get-Random -Minimum 100000 -Maximum 1000000)}
  $expected[$name] = $record
  return $record
}

$word = New-Object -ComObject Word.Application
try {
  $word.DisplayAlerts = 0
  foreach ($entry in @{doc=0;docx=12;docm=13;odt=23;rtf=6}.GetEnumerator()) {
    $file = "word."+$entry.Key
    $markers = New-FormatValues $file
    $doc = $word.Documents.Add()
    try {
      $doc.Range().Text = "样本 $($markers.head)`r数据 $($markers.mid)`r结尾 $($markers.tail)"
      $doc.SaveAs2((Join-Path $folder $file), $entry.Value)
    } finally { $doc.Close(0) }
  }
} finally { $word.Quit() }

$ppt = New-Object -ComObject PowerPoint.Application
try {
  foreach ($entry in @{ppt=1;pptx=24;pptm=25;ppsx=28;odp=35}.GetEnumerator()) {
    $file = "slides."+$entry.Key
    $markers = New-FormatValues $file
    $deck = $ppt.Presentations.Add(0)
    try {
      $deck.Slides.Add(1,12).Shapes.AddTextbox(1,10,10,400,50).TextFrame.TextRange.Text = "样本 $($markers.head)"
      $table = $deck.Slides.Add(2,12).Shapes.AddTable(2,2,10,10,400,200).Table
      $table.Cell(2,1).Shape.TextFrame.TextRange.Text = "数据 $($markers.mid)"
      $deck.Slides.Add(3,12).Shapes.AddTextbox(1,10,10,400,50).TextFrame.TextRange.Text = "结尾 $($markers.tail)"
      $deck.SaveAs((Join-Path $folder $file), $entry.Value)
    } finally { $deck.Saved = -1; $deck.Close() }
  }
} finally { $ppt.Quit() }

$excel = New-Object -ComObject Excel.Application
try {
  $excel.DisplayAlerts = $false
  foreach ($entry in @{xlsx=51;xlsm=52;xls=56;xlsb=50;ods=60}.GetEnumerator()) {
    $file = "native."+$entry.Key
    $markers = New-FormatValues $file
    $book = $excel.Workbooks.Add()
    try {
      $sheet = $book.Worksheets.Item(1)
      $sheet.Range("A1").Value2 = $markers.head
      $sheet.Range("A2").Value2 = $markers.mid
      $sheet.Range("B2").Value2 = 'MATRIX_HIDDEN_VALUE'
      $sheet.Columns.Item(2).Hidden = $true
      $sheet.Range("C3").Value2 = $markers.tail
      $book.SaveAs((Join-Path $folder $file), $entry.Value)
    } finally { $book.Close($false) }
  }
} finally { $excel.Quit() }

[io.file]::WriteAllText((Join-Path $root 'native.json'), ($expected | ConvertTo-Json))
