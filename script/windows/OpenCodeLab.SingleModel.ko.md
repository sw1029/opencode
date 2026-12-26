# PowerShell에서 단일 모델로 OpenCode 정책 비교하기

이미 구동 중인 모델 하나를 그대로 사용해 시스템 프롬프트와 컨텍스트 압축 방식을 독립적으로 바꾼다. 이 가이드의 소스 실행 예제는 Windows x64, **PowerShell 7.4 이상**(`pwsh`), Bun 1.4.4를 사용한다. [빌드 스크립트](./Build-OpenCode.ps1)는 Windows PowerShell 5.1에서도 실행할 수 있다. [Lab 실행기](./Invoke-OpenCodeLab.ps1)가 검사하는 소스 모듈은 EXE의 번들 포함 여부를 보증하지 않는다.

**처음에는 1 → 2A 또는 2B → 3 → 4 → 5 순서로 같은 PowerShell 창에서 실행한다.** 첫 두 호출은 연동과 정책 선택을 확인한다. 장기 과제에서 압축이 실제로 적용됐는지 판단하는 방법은 6절에 있다.

| 바꿀 항목 | 선택값 | 무엇이 바뀌는가 |
| --- | --- | --- |
| `-PromptMode` | `original`, `hermes`, `pi` | 주 요청의 기본 조합, 세 구간 배치, 도구별 섹션 구성 |
| `-CompactionMode` | `original`, `hermes`, `pi` | 기본 압축, 중간 구간을 요약하는 lean 정책, 최근 구간과 분할 턴을 고려하는 정책 |
| `-Timing` | `sync`, `background`, `original` | 선계산 끄기, 허용, 설정 유지. Pi는 선계산을 하지 않는다. |
| `-Seed` | 생략 또는 0 이상의 정수 | 요청에 명시한다. 서버가 해당 값을 실제로 지원하는지 기록한다. |

두 모드의 순서는 항상 **프롬프트 / 압축**이다. 예를 들어 `hermes/pi`는 Hermes 조합과 Pi 압축이다. `original/original`로 다시 실행하면 두 정책을 모두 원복한다. 실행 중인 세션의 구현은 바뀌지 않는다.

## 연결 방식부터 확인한다

- 모델 API가 이미 떠 있다면 그 서버의 주소와 모델 ID를 사용한다. 예시의 `--standalone`은 매번 별도 OpenCode 서버만 시작한다. 추론 서버나 모델을 다시 띄우지 않는다.
- 이미 연결한 대상이 **원격 OpenCode 서비스**라면 정책 로딩과 계측은 해당 서비스 프로세스에서 일어난다. 그 호스트에서 이 가이드를 사용하거나 같은 모델 API에 로컬 하네스를 연결한다. [`--server`와 `--standalone`](../../packages/cli/src/services/server-connection.ts#L28)은 함께 쓸 수 없다. 이 버전의 [`run` 옵션](../../packages/cli/src/commands/commands.ts#L419)에 `--attach`와 `--dir`은 없다.
- 실험별 홈과 DB가 분리되어 기존 사용자 홈의 인증·설정이 자동으로 따라오지 않을 수 있다. 필요한 설정은 `-ConfigFile`과 인증 환경 변수로 전달한다. [LAN 실행기](./Start-OpenCodeLan.ps1#L98)는 인라인 설정을 덮어쓰므로 측정 호출에는 사용하지 않는다.

## 1. 하네스와 과제 폴더 준비

주 저장소 루트에서 시작한다. 아래 예제는 현재 커밋으로 세 개의 독립된 Git 작업 트리를 만들고 `prompt` 슬롯에 의존성을 설치한다. 비교하는 동안 같은 슬롯에서 두 정책을 전환한다. **커밋하지 않은 변경은 새 작업 트리로 복사되지 않는다.** 사용하려는 변경이 기준 커밋에 있는지 확인한다.

```powershell
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion -lt [version]'7.4') { throw 'PowerShell 7.4 이상에서 실행하세요.' }
$ocRoot = (Resolve-Path .).Path
$ocLauncher = (Resolve-Path .\script\windows\Invoke-OpenCodeLab.ps1).Path
$ocGroup = 'single-' + [guid]::NewGuid().ToString('N').Substring(0,8)
$ocGroupDir = Join-Path (Split-Path $ocRoot -Parent) "opencode-lab\$ocGroup"
$ocManifest = & $ocLauncher -Name $ocGroup -BaseRef HEAD | ConvertFrom-Json
$ocTree = ($ocManifest.slots | Where-Object slot -eq 'prompt').worktree
& "$ocTree\script\windows\Build-OpenCode.ps1" -SetupOnly
$ocBun = "$ocTree\.cache\bun-1.4.4-x64\node_modules\@oven\bun-windows-x64\bin\bun.exe"
if (!(Test-Path -LiteralPath $ocBun)) { $ocBun = (Get-Command bun.exe -CommandType Application).Source }
if ((& $ocBun --version) -ne '1.4.4') { throw 'Bun 1.4.4 확인 필요' }
$ocTask = Join-Path $ocGroupDir 'single-model-task'
[void][IO.Directory]::CreateDirectory($ocTask)
$ocReport = Join-Path $ocTree 'packages\core\script\lab-report.ts'
$ocManifest.commit
$ocManifest.slots | Select-Object slot, worktree | Format-Table
```

`$ocTask`는 실험용 빈 폴더다. 실제 과제를 실행하려면 동일한 시작 상태로 복원 가능한 **별도 과제 사본의 절대경로**로 변경한다. 명령은 파일을 읽고 변경할 수 있다. 코드나 지침을 모델 서버에 보내도 되는 사본만 쓴다. 새 `RunId`는 과제 폴더를 초기화하지 않는다.

기존 그룹을 다시 쓰려면 `$ocGroup`에 그 이름을 넣고 생성 명령을 `$ocManifest = Get-Content -LiteralPath "$ocGroupDir\lab.json" -Raw | ConvertFrom-Json`으로 바꾼다. 실행 전 `git -C "$ocTree" status --short -uall`로 잔여 편집을 확인한다. `lab.json`의 기준 SHA만으로 사후 추가한 모듈까지 식별할 수 없다.

## 2. 별도로 연결된 단일 모델 지정

### 2A. 기존 설정 파일이 있을 때

이미 동작하는 단일 모델 설정의 절대경로와 실제 `provider/model`을 넣고 3절로 간다. 모델 ID 안의 `/`도 유지한다. 아래 검증 함수는 변형 접미사나 라우팅 별칭이 없는 직접 모델 ID를 전제로 한다.

```powershell
$ocConfig = (Resolve-Path 'D:\lab\single-model.json').Path
$ocTarget = 'my-provider/team/my-model'
```

기존 설정에 다른 보조 모델이 지정됐는지 확인한다. `agents.compaction.model`, `agents.title.model`, `agents.summary.model`이 있으면 같은 모델로 맞춘 실험용 사본을 사용한다. 외부 플러그인·서브에이전트·Code Mode의 별도 모델 호출은 끈다. 서버에서 별칭을 실제로 어느 체크포인트에 매핑했는지는 서버 설정에서도 확인한다.

### 2B. OpenAI 호환 모델 API 주소만 있을 때

스트리밍 Chat Completions를 지원하는 서버용 예시다. URL, 모델 ID, 문맥 창과 최대 출력을 실제 값으로 바꾼다. `/models`나 `/chat/completions`까지 붙이지 않는다. 목록 API가 있으면 `& .\script\windows\Start-OpenCodeLan.ps1 -BaseUrl $ocUrl -ListModels`로 ID를 조회할 수 있다.

키를 요구할 때만 먼저 `$env:OC_LAB_KEY = [Net.NetworkCredential]::new('', (Read-Host 'API key' -AsSecureString)).Password`로 현재 프로세스에 설정한다. 원격 인증에는 HTTPS를 사용한다. 설정에 키 값은 넣지 않는다. 아래 블록은 `OC_LAB_KEY`가 설정돼 있으면 그 값을 예시 주소에 사용할 수 있으므로 주소와 인증 대상을 먼저 확인한다.

```powershell
$ocUrl = 'http://127.0.0.1:8000/v1'
$ocModelId = 'team/my-model'
$ocTarget = "lab-one/$ocModelId"
$ocProvider = @{
    name = 'Single model'
    package = '@opencode/ai/providers/openai-compatible'
    settings = @{ baseURL = $ocUrl }
    models = @{
        $ocModelId = @{
            name = $ocModelId
            capabilities = @{ input = @('text'); tools = $true }
            limit = @{ context = 128000; output = 8000 }
        }
    }
}
if ($env:OC_LAB_KEY) { $ocProvider.env = @('OC_LAB_KEY') }
$ocSpec = @{
    model = $ocTarget
    providers = @{ 'lab-one' = $ocProvider }
    agents = @{
        compaction = @{ model = $ocTarget }
        title = @{ model = $ocTarget }
        summary = @{ model = $ocTarget }
    }
    policies = @(
        @{ action = 'provider.use'; resource = '*'; effect = 'deny' }
        @{ action = 'provider.use'; resource = 'lab-one'; effect = 'allow' }
        @{ action = 'websearch.use'; resource = '*'; effect = 'deny' }
    )
    permissions = @(@{ action = 'subagent'; resource = '*'; effect = 'deny' })
    experimental = @{ full_codemode = $false; codemode_agents = $false }
    compaction = @{ auto = $true }
    share = 'disabled'
    update = 'disable'
}
$ocConfig = Join-Path $ocGroupDir ("single-" + [guid]::NewGuid().ToString('N') + '.json')
[IO.File]::WriteAllText($ocConfig, ($ocSpec | ConvertTo-Json -Depth 12))
```

도구 호출이 지원되지 않는 모델에서는 `tools = $false`와 모든 도구를 거부하는 권한 설정을 함께 적용하고 텍스트 비교만 진행한다. 이 경우 도구 묶음 보존 시험은 제외한다. 과제 실행 권한은 모델 접속 정책과 별개다.

## 3. 실행 함수 등록

아래 블록은 현재 PowerShell 창에만 함수를 정의한다. 실행기는 임시 홈과 DB를 할당한다. [CLI는 현재 폴더를 과제로 인식](../../packages/cli/src/run/run.ts#L63)하므로 과제 폴더로 이동하기 전에 CLI 경로를 얻는다. 자식 서버가 [소스 진입점을 다시 실행](../../packages/cli/src/util/process.ts#L5)할 때도 Solid 변환기가 먼저 로드되도록 실행별 `tmp\lab-entry.mjs`에 두 파일의 로딩 순서를 기록한다. 저장소와 과제 파일은 편집하지 않는다.

각 실행의 `RunId`와 세션 ID는 새로 만든다. `-Turns`에 여러 요청을 주면 한 번의 `-Measure` 안에서 같은 세션을 이어 쓴다. `--title`로 자동 제목 요청을 줄이고, 모델과 두 정책이 실제 기록과 다르면 중단한다. 따옴표를 포함한 요청도 한 인수로 전달하도록 함수 안에서 네이티브 인수 전달 방식을 `Standard`로 고정한다.

```powershell
function Invoke-OcLabCase {
    param(
        [ValidateSet('original','hermes','pi')][string]$PromptMode = 'original',
        [ValidateSet('original','hermes','pi')][string]$CompactionMode = 'original',
        [ValidateSet('sync','background','original')][string]$Timing = 'sync',
        [Parameter(Mandatory)][string[]]$Turns,
        [int]$Seed
    )
    $PSNativeCommandArgumentPassing = 'Standard'
    $ocRun = "case-$PromptMode-$CompactionMode-" + [guid]::NewGuid().ToString('N')
    $ocSession = 'ses_' + [guid]::NewGuid().ToString('N')
    $ocOptions = @{
        Name = $ocGroup; Slot = 'prompt'; RunId = $ocRun
        PromptMode = $PromptMode; CompactionMode = $CompactionMode
        Timing = $Timing; ConfigFile = $ocConfig; Measure = $true
    }
    if ($PSBoundParameters.ContainsKey('Seed')) { $ocOptions.Seed = $Seed }
    Write-Host "RunId $ocRun"
    & $ocLauncher @ocOptions -Action {
        $ocEntry = (Resolve-Path .\packages\cli\src\index.ts).Path
        Push-Location .\packages\cli
        try {
            $ocPreload = & $ocBun --no-install -e "console.log(Bun.resolveSync('@opentui/solid/preload', process.cwd()))"
            if ($LASTEXITCODE) { throw 'CLI 의존성 확인 필요' }
        } finally { Pop-Location }

        $ocBoot = Join-Path $env:TEMP 'lab-entry.mjs'
        $ocLoad = @($ocPreload, $ocEntry) | ForEach-Object {
            'await import(' + (([uri]$_).AbsoluteUri | ConvertTo-Json -Compress) + ')'
        }
        [IO.File]::WriteAllLines($ocBoot, [string[]]$ocLoad)
        $ocOldProject = $env:OPENCODE_CONFIG_PROJECT_DISABLE
        $ocOldClaude = $env:OPENCODE_DISABLE_CLAUDE_CODE
        Push-Location -LiteralPath $ocTask
        try {
            $env:OPENCODE_CONFIG_PROJECT_DISABLE = '1'
            $env:OPENCODE_DISABLE_CLAUDE_CODE = '1'
            $ocArgs = @('--no-install', $ocBoot,
                'run', '--standalone', '--format', 'json', '--title', 'Lab',
                '--session', $ocSession, '-m', $ocTarget, '--')
            $ocElapsed = [Diagnostics.Stopwatch]::StartNew()
            $ocAnswers = foreach ($ocTurn in $Turns) {
                $ocLines = & $ocBun @ocArgs $ocTurn
                if ($LASTEXITCODE) { throw "CLI 종료 코드 $LASTEXITCODE, RunId $ocRun" }
                $ocEvents = @($ocLines | ConvertFrom-Json)
                if (!$ocEvents.Count -or $ocEvents.type -contains 'error' -or
                    @($ocEvents | Where-Object { $_.sessionID -cne $ocSession }).Count) {
                    throw 'CLI 오류 또는 세션 불일치'
                }
                ($ocEvents | Where-Object type -eq 'text' | ForEach-Object { $_.part.text }) -join ''
            }
            $ocElapsed.Stop()
            $ocLog = $env:HARNESSLAB_TRACE
            $ocRows = @(Get-Content -LiteralPath $ocLog -Encoding utf8 | ConvertFrom-Json)
            $ocRequests = @($ocRows | Where-Object type -eq 'request')
            $ocPrimary = @($ocRequests | Where-Object kind -eq 'primary')
            $ocOther = @($ocRequests | Where-Object {
                "$($_.provider)/$($_.model)" -cne $ocTarget -or $_.sessionID -cne $ocSession -or $_.runID -cne $ocRun
            })
            if ($ocPrimary.Count -lt $Turns.Count -or $ocOther.Count) {
                throw "모델, 세션, RunId 또는 요청 누락 확인 필요 $ocLog"
            }
            $ocCheck = & $ocBun $ocReport $ocLog
            if ($LASTEXITCODE) { throw "계측 검증 실패 $ocLog" }
            $ocSummary = ($ocCheck | ConvertFrom-Json).runs[0]
            if (!$ocSummary.paired -or $ocSummary.statuses.completed -ne $ocRequests.Count) {
                throw "요청 짝, 중단 또는 길이 제한 확인 필요 $ocLog"
            }
            foreach ($ocKind in 'primary','compaction') {
                $ocExpected = if ($ocKind -eq 'primary') { $PromptMode } else { $CompactionMode }
                $ocObserved = @($ocRows | Where-Object {
                    $_.type -eq 'policy' -and $_.kind -eq $ocKind
                } | Select-Object -ExpandProperty implementation -Unique)
                if ($ocObserved.Count -ne 1 -or $ocObserved[0] -cne $ocExpected) {
                    throw "정책 확인 실패 $ocKind $ocLog"
                }
            }
            [pscustomobject]@{
                RunId = $ocRun; Session = $ocSession; Trace = $ocLog
                Model = $ocTarget; WallMs = $ocElapsed.ElapsedMilliseconds
                Answers = @($ocAnswers); FirstSystem = $ocPrimary[0].input.system.hash
                Checkpoints = @($ocRows | Where-Object {
                    $_.type -eq 'compaction' -and $_.event -eq 'completed'
                }).Count
            }
        } finally {
            $env:OPENCODE_CONFIG_PROJECT_DISABLE = $ocOldProject
            $env:OPENCODE_DISABLE_CLAUDE_CODE = $ocOldClaude
            Pop-Location
        }
    }
}
```

## 4. 연결 및 토글 확인

다음 두 호출부터 실제 모델을 사용한다. 짧은 입력으로 연결과 정책 선택을 확인한다. 두 정책을 동시에 바꾼 이 예제는 배선 확인용이다. 개별 정책의 성능 비교는 6절처럼 한 축씩 바꾼다.

```powershell
$ocMessage = '다른 작업 없이 OK만 답하세요.'
$ocA = Invoke-OcLabCase -Turns $ocMessage
$ocA | Format-List
$ocB = Invoke-OcLabCase -Turns $ocMessage -PromptMode hermes -CompactionMode pi
$ocB | Format-List
```

`Answers`에서 답을 확인한다. 짧은 요청에서는 `Checkpoints = 0`이 정상이다. 실제 로그는 `..\opencode-lab\<그룹>\runtime\prompt\<RunId>\events.jsonl`에 남는다. 측정 중 실패하면 경고에서 실행 ID와 같은 폴더의 `stderr.log` 경로를 확인한다. CLI 응답 전체는 별도 파일에 저장하지 않는다. 세션 DB에는 대화가 보관되며 진단 로그에도 민감한 정보가 있을 수 있으니 공유 전에 검토한다.

## 5. 두 실행 비교

대조군을 먼저 입력한다. 한 실행만 집계하려면 두 번째 경로를 뺀다.

```powershell
$ocJson = & $ocBun $ocReport $ocA.Trace $ocB.Trace
if ($LASTEXITCODE) { throw '리포트 생성 실패' }
$ocStats = $ocJson | ConvertFrom-Json
$ocStats.runs | ForEach-Object {
    [pscustomobject]@{
        Run = $_.runID; Reported = $_.provider.reported; Requests = $_.provider.requests
        Total = $_.provider.total; SystemEstimate = $_.byKind.primary.systemEstimate
        FirstTextMs = $_.medianFirstTextMs; CacheRead = $_.provider.cacheReadRatio
        Checkpoints = [int]$_.compaction.events.completed; WaitMs = $_.compaction.waitMs
    }
} | Format-Table
$ocStats.comparison | ConvertTo-Json -Depth 4
```

| 확인할 값 | 읽는 방법 |
| --- | --- |
| `paired`, `httpSends` | `request-start`와 `request`의 ID 대응 여부와 HTTP 훅이 전송에 위임한 횟수다. 이전 로그는 `paired=false`일 수 있다. 중복 ID, 끊어진 쌍, 모델·세션 혼합은 집계를 중단한다. |
| `statuses`, `finishes`, `toolCalls`, `toolOutcomes` | `length`는 `truncated`다. 도구 제안 횟수와 실제 로컬 실행 결과를 구분한다. 거절은 `denied`, 취소는 `interrupted`로 기록한다. 도구 완료와 과제 합격은 별도로 평가한다. |
| `runs[].provider.reported / requests` | 입력·출력 토큰을 모두 확인한 호출 수와 전체 호출 수다. 한쪽만 보고해도 `missingUsage`에 포함하며, 모순된 수치는 `invalidUsage`로 집계한다. 이때 `total`과 불완전한 사용량 기반 추정 비용은 `null`이다. 공급자가 직접 보고한 금액과 `reportedSubtotal`은 보존한다. |
| `comparison.total.delta`, `reduction` | 각각 B − A, 1 − B/A다. 대조군 10,000과 후보 8,000이면 −2,000과 0.2다. 비율은 100을 곱해 %로 읽는다. |
| `byKind.primary.systemEstimate` | 주 요청의 시스템 문구 **누적 문자 기반 추정치**다. 첫 요청만 보려면 첫 `primary` 행의 `input.system.estimatedTokens`를 쓴다. |
| `byKind.compaction`, `compaction.events` | 요약 요청 횟수·비용과 압축 완료 횟수다. 분할 요약, 재시도, 선계산 때문에 서로 다를 수 있다. |
| `provider.cacheReadRatio`, `read`, `write` | 서버가 보고한 값만 비교한다. 입력에 캐시 읽기·쓰기가, 출력에 추론이 포함되어 있으므로 총량에 다시 더하지 않는다. |
| `medianFirstTextMs`, `WallMs` | 첫 값은 주 요청별 첫 텍스트까지의 중앙값이다. 두 번째는 로컬 CLI·서버 시작과 종료, 여러 턴을 포함한 실측 경과시간이다. |
| `compaction.foregroundMs`, `waitMs` | 시작 이벤트 이후의 전면 압축 시간과 그중 선계산을 기다린 시간이다. 두 값을 합산하지 않는다. `unusedBackground` 비용도 이미 요청 합계에 있다. |

[리포트](../../packages/core/script/lab-report.ts)에서 훅이 직접 보고한 비용은 `compaction.hooks.usd`, 미채택 선계산 몫은 `unusedUsd`에 남는다. `usd`가 없으면 비용을 0으로 해석하지 않는다. `events.jsonl`에서 확인되는 단일 모델은 Core가 기록한 호출 기준이다. `input.system.hash`는 Core 단계의 결합문 해시다. HTTP 본문까지 대조할 때는 `request` 행의 `http[].bodyHash`를 통제된 수신 서버에서 얻은 원본 바이트의 SHA-256과 비교한다. 스트림 본문은 별도로 읽지 않아 해시가 `null`일 수 있다.

## 6. 원인별 비교와 장기 세션

먼저 같은 `original/original`을 두 번 실행해 반복 편차를 확인한다. 그런 다음 동일 입력에 아래 인자만 바꾼다. 모델 수와 별개로 전체 조합은 3 × 3이다.

| 비교 목적 | `Invoke-OcLabCase`에 추가할 인자 |
| --- | --- |
| 대조군, 원복 | `-PromptMode original -CompactionMode original` |
| 프롬프트만 | `-PromptMode hermes` 또는 `-PromptMode pi` |
| 압축만 | `-CompactionMode hermes` 또는 `-CompactionMode pi` |
| 선계산 영향 | `-CompactionMode hermes -Timing sync`와 `-CompactionMode hermes -Timing background` |
| 상호작용 | `-PromptMode pi -CompactionMode hermes` 등 나머지 조합 |

다음은 세션 연속성을 확인하는 최소 입력이다. 실제 압축 비교에서는 두 요청 사이에 **동일하게 고정한 여러 턴의 과제**를 넣는다. 한 번의 긴 인수는 Windows 길이 제한에 걸릴 수 있다. 큰 입력은 과제 사본에 둔 파일을 단계별로 읽게 한다.

```powershell
$ocTurns = @(
    '이 과제의 제약은 파일을 바꾸지 않는 것입니다. 식별자 RAVEN-314를 기억하고 확인만 하세요.'
    '앞선 제약과 식별자를 한 줄로 말하세요.'
)
$ocRef = Invoke-OcLabCase -Turns $ocTurns
$ocCandidate = Invoke-OcLabCase -Turns $ocTurns -CompactionMode pi
$ocRef, $ocCandidate | Format-List RunId, Session, Answers, Checkpoints, Trace
```

비교에는 5절의 `$ocA`, `$ocB` 대신 `$ocRef`, `$ocCandidate`를 전달한다. 발동 여부와 요청을 확인하려면 다음을 실행한다.

```powershell
$ocLogRows = Get-Content -LiteralPath $ocCandidate.Trace -Encoding utf8 | ConvertFrom-Json
$ocLogRows | Where-Object type -eq 'request' |
    Select-Object kind, provider, model, status, finish, maxTokens, seed, part, background | Format-Table
$ocLogRows | Where-Object type -eq 'compaction' |
    Select-Object event, reason, due, tokens, threshold, ceiling, background, compactionID, adoptedID | Format-Table -Wrap
```

- `Checkpoints`는 기본 서비스에 위임된 결과까지 센다. 선택한 정책의 실행을 확인할 때는 `policy` 선택, 같은 `compactionID`의 `started`와 `completed`, 후속 `primary` 요청을 순서대로 확인한다. `delegated`는 기본 서비스 위임, `hook`은 외부 요약 공급이다. `precompute`나 `skipped`만으로 압축 효과를 판정하지 않는다.
- 창 128,000과 출력 예약 8,000에서 Hermes의 기본 발동점은 90,000 이상이고 Pi는 111,616 초과다. 실측 유무, 보호 구간과 사용량 계산이 달라 실제 발동 위치는 달라질 수 있다. Pi는 최근 20,000토큰을 보존할 경계가 필요하다. 초반 제약을 나중에 다시 확인하는 장기 과제에서 압축 전후를 비교한다.
- `--standalone`을 다시 호출하면 DB는 이어지지만 메모리의 선계산은 종료된다. 채택과 폐기를 측정하려면 한 CLI 호출 안에 도구 실행과 다음 모델 요청이 여러 번 이어지는 과제를 쓴다. `run -- '/compact'`는 일반 텍스트 입력이다.
- 파일 변경이 있는 과제는 각 실행 전에 동일한 커밋·파일 상태로 준비한다. 모델 버전, 한도, 도구, 샘플링, 캐시 조건과 성공 기준을 기록하고 A→B, B→A 순서를 번갈아 실행한다. 새 홈으로 서버 캐시가 초기화되지는 않는다. 실패·중단 비용도 따로 보고한다.

### 문제 해결

| 현상 | 확인할 내용 |
| --- | --- |
| `Missing ... implementation` | 슬롯에 `packages/core/src/session/lab/{prompt,compaction}` 파일이 있는지와 소문자 ID를 확인한다. |
| `Trace or stderr already exists` | 새 RunId를 쓴다. 동일 과제의 여러 턴은 한 함수 호출에 묶는다. |
| `Standalone server exited`, JSX 로딩 오류 | 해당 사본의 의존성 설치와 `lab-entry.mjs` 생성 여부를 확인한다. 로컬 루프백 접속이 허용되어야 한다. |
| 모델 불일치, 401, 404 | 외부 설정 경로, 키 변수, 실제 API 루트, 모델 ID·별칭 및 보조 모델을 확인한다. |
| 토글했지만 수치가 같다 | `prompt.implementations`와 `compaction.policy.implementations`, 발동·위임 이벤트, 서버 사용량 보고를 확인한다. 모델 훅이 문구를 바꿀 수도 있다. |
| 첫 시스템 해시가 매번 다르다 | RunId별 임시 경로, 날짜, 에이전트, 지침과 도구 목록을 먼저 점검한다. 해시 차이만으로 성능 차이를 판단하지 않는다. |

이번 세션에서 키를 새로 설정했다면 종료 후 `Remove-Item Env:OC_LAB_KEY -ErrorAction SilentlyContinue`로 지운다. [재현 한계 검증 설계안](./OpenCodeLab.Fidelity.ko.md)에는 현 로그로 확인 가능한 사항과 별도 관측이 필요한 사항을 구분했다.
