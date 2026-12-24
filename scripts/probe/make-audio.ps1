# Generates small 16 kHz mono s16le speech fixtures for the live M0 probes.
# Uses the built-in Windows SAPI voice (Microsoft Huihui Desktop, zh-CN). No network.
# Output: scripts/probe/out/audio/*.wav (out/ is gitignored).
param([string]$OutDir = (Join-Path $PSScriptRoot 'out\audio'))
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$phrases = [ordered]@{
  'p3_hello'    = '你好，请用一句话简短地介绍一下你自己。'
  'p3_short'    = '请说：你好，我是语音助手。'
  'p4_tool'     = '测试工具，请调用 echo 工具，把你好世界作为文本参数。'
  'p4_tool_alt' = '测试工具。'
  'p5_task'     = '帮我派发一个后台任务，计算二加三等于多少，然后把结果告诉我。'
  'p5_task2'    = '再派发一个后台任务，告诉我今天适合做什么运动。'
  'p5c_task'    = '帮我派发一个后台任务，告诉我今天适合做什么运动，推荐两种就好。'
  'p6_cancel'   = '帮我派发一个后台任务，慢慢从一数到一百。'
  'p7_task'     = '帮我派发一个后台任务，写一首关于春天的短诗。'
  'p7_codeword' = '你的代号是什么？请只回答代号。'
  'p8_hello'    = '你好。'
}
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SelectVoice('Microsoft Huihui Desktop')
$synth.Rate = 0
foreach ($name in $phrases.Keys) {
  $path = Join-Path $OutDir ($name + '.wav')
  $synth.SetOutputToWaveFile($path, $fmt)
  $synth.Speak($phrases[$name])
  $synth.SetOutputToNull()
  $bytes = (Get-Item $path).Length
  Write-Host "$name.wav  $bytes bytes"
}
$synth.Dispose()
