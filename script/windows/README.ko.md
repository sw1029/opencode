# Windows에서 OpenCode EXE 빌드와 내부망 모델 연결

Windows PC에서 터미널용 `opencode.exe`를 만들고, 다른 PC의 OpenAI 호환 Chat Completions 서버를 사용한다. IP, 포트, 모델 ID와 키는 실행할 때 정하므로 서버가 바뀌어도 다시 빌드할 필요가 없다. 그래픽 데스크톱 앱은 아래 [별도 빌드 절차](#데스크톱-앱)를 따른다.

**ZIP을 받은 경우** 압축을 풀고 해당 폴더에서 PowerShell을 연다. `$lan = (Resolve-Path .\Start-OpenCodeLan.ps1).Path`를 실행한 후 [내부망 모델 선택](#2-내부망-모델-선택)으로 이동한다.

## 1. 소스에서 빌드

Windows x64 또는 ARM64, Git for Windows와 PowerShell 5.1 이상을 준비한다. [루트 package.json](../../package.json)의 `packageManager`에 지정된 Bun이 PATH에 없으면 Node.js와 `npm.cmd`가 필요하다. 스크립트가 정확한 버전의 Windows용 Bun을 저장소의 `.cache`에 설치한다. 시스템 PATH와 전역 패키지는 변경하지 않는다.

```powershell
git clone https://github.com/sw1029/opencode.git
Set-Location .\opencode
.\script\windows\Build-OpenCode.ps1 -Zip
```

이미 클론했다면 저장소 루트에서 마지막 줄만 실행한다. 로컬 스크립트 실행이 제한된 PC에서는 조직의 실행 정책을 확인한다. 허용되는 경우 이번 프로세스에서만 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\script\windows\Build-OpenCode.ps1`로 실행할 수 있다.

스크립트는 `bun install --frozen-lockfile`로 의존성을 준비하고 [CLI 빌드 스크립트](../../packages/cli/script/build.ts)로 현재 플랫폼용 실행 파일을 만든 뒤 `--version`을 검사한다. 기본 빌드는 TUI를 포함하며 Rune Web 번들은 생략한다. 빌드할 때마다 **`dist\windows-cli` 전체가 교체된다.** 실행 중인 이전 EXE는 먼저 종료하고 개인 파일은 이 폴더 밖에 보관한다.

```powershell
# x64 기준. ARM64에서는 cli-windows-arm64를 사용한다.
$bin = (Resolve-Path .\dist\windows-cli\cli-windows-x64\bin).Path
& "$bin\opencode.exe" --version
$lan = "$bin\Start-OpenCodeLan.ps1"
```

| 옵션 | 용도 |
| --- | --- |
| `-SetupOnly` | Bun과 의존성만 준비한다. |
| `-Zip` | EXE, LAN 실행 스크립트, 이 가이드와 라이선스를 `dist\windows-cli\opencode-windows-x64.zip`에 묶고 SHA256을 출력한다. 파일명은 대상 아키텍처에 따라 달라진다. |
| `-SkipInstall` | 이미 설치된 Bun과 의존성으로 다시 빌드한다. 잠금 파일이 바뀌었다면 일반 빌드를 실행한다. |
| `-SkipRipgrep` | ripgrep 다운로드와 내장을 생략한다. 실행 PC의 PATH에 `rg.exe`를 준비한다. |
| `-Baseline` | 구형 x64 CPU를 위한 `cli-windows-x64-baseline` 대상을 만든다. |
| `-WebDir <폴더>` | 미리 빌드한 Rune Web을 포함한다. `packages\desktop`에서 `pwsh -File .\scripts\web.ps1 -NoServe`로 만든 후 루트에서 `-WebDir .\packages\desktop\target\web`을 지정한다. |

처음 빌드할 때 npm 레지스트리와 GitHub 릴리스에 접근할 수 있어야 한다. `-SkipInstall`만으로는 ripgrep, Bun 컴파일 대상 등의 다운로드가 모두 차단되지 않는다. 외부망과 분리된 PC에는 연결 가능한 Windows 빌드 PC에서 만든 **`bin` 폴더의 `opencode.exe`와 `Start-OpenCodeLan.ps1`을 함께** 옮긴다. 실행 PC에는 Bun과 npm이 필요 없다. 프로젝트에서 Git 명령과 셸을 사용하려면 Git for Windows도 준비한다.

## 2. 내부망 모델 선택

예시는 Windows 클라이언트에서 모델 서버 `192.168.10.20:8000`으로 접속한다. 모델 서버가 자기 PC의 루프백에만 바인딩되어 있으면 다른 PC에서 연결되지 않는다. 서버가 내부망 주소에서 수신하는지, 서버 방화벽이 해당 클라이언트의 접근을 허용하는지 확인한다. OpenCode의 수신 포트를 열 필요는 없다.

```powershell
# 예시 IP와 포트는 실제 서버 값으로 바꾼다.
Test-NetConnection 192.168.10.20 -Port 8000
# bin 폴더를 옮겼다면 실제 경로로 지정한다.
# $lan = 'C:\Tools\OpenCode\Start-OpenCodeLan.ps1'
$server = @{ BaseUrl = 'http://192.168.10.20:8000/v1' }
& $lan @server -ListModels
```

`BaseUrl`은 API 루트다. 프록시 경로가 있으면 `https://gateway.intra/llm/v1`처럼 포함한다. 끝에 `/models`나 `/chat/completions`를 넣지 않는다. `--server`는 OpenCode 서버에 연결하는 옵션이므로 모델 서버 주소를 넣는 곳이 아니다.

### 인증이 필요한 경우

HTTPS를 사용하고 키는 프로세스 환경 변수에 넣는다. 아래는 키를 화면이나 명령 기록에 남기지 않는 예다. 사내 인증서가 필요하면 신뢰할 수 있는 사내 CA를 Windows에 등록한다. 평문 HTTP에서는 키와 대화 내용이 암호화되지 않는다.

```powershell
$server = @{ BaseUrl = 'https://gateway.intra/llm/v1'; ApiKeyEnv = 'OPENCODE_LAN_API_KEY' }
$secret = Read-Host 'LAN API key' -AsSecureString
$env:OPENCODE_LAN_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password
$secret.Dispose()
& $lan @server -ListModels
```

### 모델 확인 및 사용

```powershell
# -ListModels에 표시된 정확한 ID로 바꾼다. 조직명/모델명이나 :태그도 유지한다.
$model = 'team/my-coder:latest'
& $lan @server -ModelId $model -Check
& $lan @server -ModelId $model -Prompt 'Reply with OK'

# 실제 작업할 프로젝트 폴더에서 실행한다.
& $lan @server -ModelId $model

# 인증 변수를 사용했다면 작업 후 지운다.
Remove-Item Env:OPENCODE_LAN_API_KEY -ErrorAction SilentlyContinue
```

- `-ListModels`는 게이트웨이의 `GET /models`에서 `data[].id`를 읽는다. EXE 없이도 실행된다.
- `-Check`는 서버 목록과 `opencode.exe models --standalone` 양쪽에서 선택한 ID를 확인한다. 실제 생성은 `-Prompt`로 확인한다. 목록 API가 없는 서버에서는 알고 있는 ID로 바로 `-Prompt`를 사용한다.
- 텍스트 입력과 도구 호출을 기본으로 설정한다. 서버가 도구 호출을 지원하지 않으면 `-NoTools`를 추가한다. 이 경우 파일 편집과 명령 실행 같은 에이전트 기능이 제한된다. 서버 한도가 알려져 있으면 예를 들어 `-ContextWindow 32768 -MaxOutput 4096`을 지정한다.
- 다른 경로의 실행 파일을 사용하려면 `-ExePath 'C:\Tools\OpenCode\opencode.exe'`를 지정한다.

## 3. 설정 범위와 문제 해결

[실행 스크립트](Start-OpenCodeLan.ps1)는 `OPENCODE_CONFIG_CONTENT`에 [현재 설정 형식](../../packages/schema/src/config/provider.ts)의 `providers.opencode-lan`을 구성한다. 내장 `@opencode/ai/providers/openai-compatible`에 `settings.baseURL`과 모델 ID를 전달하며 인증을 지정하면 `env`에는 변수 이름만 넣는다. `--standalone`으로 별도의 서버를 실행하고 종료 시 기존 환경 변수를 복구한다. 전역 및 프로젝트 설정 파일을 수정하지 않는다. 같은 ID에 기존 인증이 저장되어 있다면 충돌할 수 있으므로 `opencode-lan`은 이 용도로만 사용한다.

실행 시 `opencode-lan`만 허용하는 모델 공급자 정책과 웹 검색 차단 정책을 적용하고 공유, 자동 업데이트와 외부 모델 목록 갱신을 끈다. 기존 조직·사용자·프로젝트 정책이 우선할 수 있고 플러그인, MCP, 셸 명령도 네트워크에 접근할 수 있다. 엄격한 망 분리는 조직의 방화벽과 프록시 정책으로 적용한다. 프롬프트와 도구가 읽은 코드가 모델 서버에 전달될 수 있으므로 신뢰하는 서버와 프로젝트에서 사용한다.

| 증상 | 확인할 사항 |
| --- | --- |
| 설치 중 패키지 또는 인증서 오류 | 사내 레지스트리의 패키지 버전과 CA 설정, GitHub 접근을 확인한다. |
| 연결 시간 초과 | 서버의 바인딩, 포트, 라우팅, 방화벽, 프록시 예외를 확인한다. |
| 401 / 403 | `-ApiKeyEnv`에 넣은 환경 변수의 존재와 모델 접근 권한을 확인한다. |
| 404 / 모델 ID 불일치 | API 루트의 경로, `/v1` 중복 여부, 모델 ID의 대소문자를 확인한다. |
| 목록은 보이지만 생성 실패 | 서버의 스트리밍 Chat Completions 지원과 도구 호출 및 토큰 한도를 확인한다. |

## 데스크톱 앱

그래픽 앱은 [별도 Rust 작업 공간](../../packages/desktop)에서 빌드한다. PowerShell 7, rustup과 MSVC용 Rust 도구 체인, Visual Studio C++ Build Tools, Windows SDK가 필요하다. 첫 빌드는 Cargo 의존성과 네이티브 터미널 관련 도구도 내려받는다.

```powershell
Push-Location .\packages\desktop
try {
    pwsh -File .\apps\desktop\scripts\release.ps1 -Profile release-quick
} finally {
    Pop-Location
}
```

x64 기본 출력은 `packages\desktop\target\x86_64-pc-windows-msvc\release-quick\opencode-desktop.exe`다. 로컬 CLI를 백엔드로 쓰려면 같은 아키텍처의 `opencode.exe`를 이 파일 옆에 `opencode-cli.exe`라는 이름으로 복사한다. 위 LAN 실행 스크립트의 설정은 해당 CLI 실행에만 적용되며 별도로 연 데스크톱 앱에 저장되지 않는다.
