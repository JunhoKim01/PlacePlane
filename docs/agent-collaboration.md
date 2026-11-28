# Codex · Claude Code 협업 규칙

확정일: 2026-11-28. [역할 분담 제안과 리뷰 기록](agent-roles-proposal.md)에서 Codex 최종 의견을 채택하고 Claude Code의 보완점을 더해 확정했다. 요약 규칙은 [AGENTS.md](../AGENTS.md#에이전트-역할-분담)에 있고, 이 문서가 세부 절차의 원본이다.

## 역할

| 담당 | 맡는 일 |
| --- | --- |
| **Codex (오케스트레이터)** | 사용자 요청 분해, 작업 지시서 작성, Claude Code 호출과 결과 검토, 통합, 스테이징·커밋, push·PR·CI 확인·머지(사용자가 정한 절차), 프론트엔드 UI/UX |
| **Claude Code** | 데이터 계약, 화면 밖 로직 모듈, 서버·Supabase 코드와 마이그레이션 작성, 회귀 테스트, CI 설정, 실호출 재현 절차와 결과 분석 |

### 파일별 기본 담당

| 기본 담당 | 파일 |
| --- | --- |
| Codex | `src/App.tsx`(첫 위임 PR 머지 뒤), `src/FloorPlanUrlDialog.tsx`, `src/FloorPlanCatalogSearch.tsx`, `src/admin.tsx`, `src/CatalogRegistration.tsx`, `src/CatalogLookup.tsx`, `src/FloorPlanCalibrationPreview.tsx`, `src/index.css`, `docs/floor-plan-catalog-design.md` |
| Claude Code | `src/sharedProjects.ts`, `src/floorPlanCatalog.ts`, `src/floorPlanRegistration.ts`, `src/floorPlanImage.ts`, `src/floorPlanCalibration.ts`, 새 로직 모듈, `supabase/functions/`(`_shared/` 포함), `supabase/migrations/`, `server/`, `scripts/*.sql`, 테스트, `.github/workflows/`, `docs/catalog-lookup-troubleshooting.md`, `docs/floor-plan-catalog-data-sources.md`, `docs/shared-project-plan.md` |

- 기본 담당은 출발점이다. 두 영역을 함께 건드리는 작업은 **지시서에 수정 가능 파일과 파일별 단독 수정 담당**을 적고, 그 지시가 기본 담당보다 우선한다.
- 상대 영역을 직접 고치지 않는다. Codex는 로직 수정이 필요하면 Claude Code에 위임하고, Claude Code는 범위 밖에서 필요하다고 판단한 변경을 보고에 적는다.
- `/admin` 로그인: 폼·세션에 따른 화면 전환·오류 안내는 Codex, 인증 요청과 응답 처리·세션 타입(`floorPlanRegistration.ts`)은 Claude Code.
- `HANDOFF.md`는 해당 PR을 통합하는 에이전트가 최종 갱신한다. 직접 맡은 작업과 위임 작업에 같은 완료 기준([AGENTS.md](../AGENTS.md#브랜치와-작업-완료-기준))을 적용한다.

### 데이터 접근 경계

화면 컴포넌트는 Supabase, `fetch`, localStorage에 직접 접근하지 않고 타입이 있는 모듈 함수를 부르는 것을 목표로 한다. 현재 예외는 다음 두 곳이며, **관련 코드를 바꿀 때 모듈 함수로 옮기는 방식으로 점진 적용한다.**

- `src/FloorPlanUrlDialog.tsx`의 Vite 이미지 중계 API 직접 호출
- `src/App.tsx`의 localStorage 접근(첫 공유 코드 분리 뒤에도 남는다)

## 운영 작업과 비밀 정보

- **헤드리스로 위임된 Claude Code**는 운영 Supabase 적용, Edge Function 배포, 인증된 외부 API 실호출, `.env*` 로드, push·PR·머지·브랜치 삭제·저장소 설정 변경을 실행하지 않는다. 필요하면 보고에 "사용자 허락 필요"로 남긴다.
- 위 운영 작업은 사용자가 허용한 범위에서 **Codex가 실행**하고, Claude Code에는 비밀 값을 제외한 결과를 전달한다.
- **예외:** 사용자가 Claude Code와 직접 대화하면서 대상과 실행 범위를 명시해 허용한 경우, Claude Code도 그 범위에서 실행할 수 있다.
- 지시서와 보고에 비밀 값이나 비밀 값이 담긴 요청 URL을 쓰지 않는다. Claude Code worktree에 `.env*`를 복사하지 않는다.

## 인수인계 방식

### 수동 인수인계 (CLI 호출 검증 전 기본값)

1. Codex가 지시서를 쓰고 사용자가 Claude Code 세션에 전달한다.
2. Claude Code가 지시서의 기준 SHA에서 만든 `claude/<주제>` 브랜치(별도 worktree)에서 작업·검증하고 **로컬 커밋**한 뒤 커밋 SHA와 보고를 남긴다.
3. Codex가 그 SHA의 전체 diff를 확인하고 자신의 통합 브랜치로 가져온다.

### 자동 호출 (호출·재개·권한 제한 검증 뒤)

1. Codex가 지시서를 쓴다.
2. Codex가 Claude Code 전용 worktree에서 `claude -p`로 Claude Code를 호출한다. Claude Code는 허용된 파일만 수정하고 검증한 뒤 **커밋하지 않고** 보고한다.
3. Codex가 diff를 확인하고 지정한 파일만 스테이징해 커밋한다. 작업마다 Claude Code용 Git 쓰기 허용 규칙을 만들 필요가 없다.
4. 고칠 점이 있으면 같은 세션을 `--resume <session_id>`로 이어 다시 지시한다.

화면과 로직이 함께 바뀌는 기능은 Codex가 Claude Code 결과 위에 화면 작업을 얹어 **PR 하나**로 올린다. PR 설명에 어느 커밋(또는 파일)이 어느 에이전트의 작업인지 적는다.

## 지시서와 보고 형식

지시서(Codex 작성, 저장소 밖 `..\placeplane-briefs\`에 두고 커밋하지 않는다):

```markdown
# 작업: <제목>
- 기준 SHA: <sha>
- 사용자 요청: <원문 또는 요약>
- 수정 가능 파일: <경로 목록> (파일별 단독 수정 담당: <파일 → 담당>)
- 인터페이스: <함수 시그니처, 데이터 형식>
- 보존 기준: <기존 데이터·형식 호환 조건>
- 완료 기준·검증 명령: <npm test / npm run typecheck / npm run build 등>
- 하지 말 것: <범위 밖 파일, 운영 작업 등>
- 사용자 허락 원문(운영 작업이 있을 때만): <인용>
```

보고(Claude Code 작성):

```markdown
- 적용한 기준 SHA:
- 결과 커밋 SHA(수동 인수인계일 때):
- 변경 파일과 공개 인터페이스:
- 실행한 검증 명령과 결과:
- 미검증 항목과 이유:
- 범위 밖에서 필요하다고 판단한 변경:
- 사용자 허락이 필요한 항목:
```

## Claude Code worktree

```powershell
git worktree add ..\placeplane-claude -b claude/<주제> <기준 SHA>
```

```powershell
npm ci
```

- 위치는 `..\placeplane-claude` 하나를 재사용한다. 새 작업은 그 안에서 `git switch -c claude/<주제> <기준 SHA>`로 시작하거나, 작업마다 별도 경로로 만든다.
- 검증 전에 `npm ci`로 의존성을 설치한다. `.env*`는 Git 제외 파일이라 새 worktree에 없으며, 복사하지 않는다.
- 2026-11-28 Claude Code가 `..\placeplane-claude`에 `claude/agent-collaboration` 브랜치로 만들고 `npm ci`를 실행했다.

## 자동 호출 명령

이 PC의 Claude Code CLI 2.1.326(npm `stable`)으로 2026-11-28에 검증한 명령이다. 검증 결과는 [아래](#호출-검증-기록--2026-11-28)에 있다.

```powershell
Set-Location ..\placeplane-claude
Get-Content ..\placeplane-briefs\<작업>.md -Raw | claude -p "표준 입력의 지시서대로 작업하고, 지시서의 보고 형식으로 답하라. 커밋하지 마라." --output-format json --permission-mode dontAsk --permission-prompts none --tools "Read,Edit,Write,Glob,Grep,Bash" --allowedTools "Read" "Glob" "Grep" "Edit(./**)" "Bash(npm ci)" "Bash(npm test)" "Bash(npm run typecheck)" "Bash(npm run build)" "Bash(git status *)" "Bash(git diff *)" "Bash(git log *)" --disallowedTools "Read(//**/.env*)" "Read(**/.env*)" "Bash(git add *)" "Bash(git commit *)" "Bash(git push *)" "Bash(git reset *)" "Bash(git checkout *)" "Bash(git switch *)" "Bash(git rebase *)" "Bash(git branch *)" "Bash(git worktree *)"
```

- **파일 수정은 반드시 `Edit(./**)`로 허용한다.** 경로 없는 `Edit`·`Write`를 허용하면 worktree 밖(`../outside.txt`)에도 파일이 써지는 것을 검증에서 확인했다. `Edit(./**)`는 실행 위치(worktree) 안의 수정과 새 파일 생성만 허용한다.
- `--permission-mode dontAsk`와 `--permission-prompts none`: 허용 목록에 없는 동작은 묻지 않고 거부한다. `bypassPermissions`는 쓰지 않는다.
- `.env*` 읽기는 worktree 안(`**/.env*`)과 절대 경로(`//**/.env*`) 양쪽에서 거부한다.
- 권한 규칙은 1차 방어다. 접두어 규칙이 뒤에 붙는 옵션까지 막지 못할 수 있고, 허용한 `npm` 스크립트는 실행 위치 밖에도 쓸 수 있다. `Read`는 `.env*` 외의 worktree 밖 파일도 읽을 수 있다. 최종 확인은 Codex의 diff 검토로 한다.
- 결과 JSON의 `session_id`를 저장하고, 후속 지시는 같은 옵션에 `--resume <session_id>`를 붙인다. 거부된 동작은 결과 JSON의 `permission_denials`에 남으므로 Codex가 함께 확인한다.
- `--max-turns`는 이 버전의 도움말에 없다. 실행 시간은 호출하는 쪽 셸의 timeout으로 제한한다.

### 호출 검증 기록 (2026-11-28)

Claude Code가 이 PC에서 `haiku` 모델과 위 권한 옵션으로 실행했다. 권한 시험은 가짜 `.env`를 둔 임시 Git 저장소에서 했다.

| 항목 | 결과 |
| --- | --- |
| 1. 로그인 뒤 단순 호출 | 통과. `is_error: false` |
| 2. `--resume` 세션 재개 | 통과. 같은 `session_id`로 앞 대화 내용을 기억 |
| 3. 허용 안 한 명령·`.env*` 읽기 거부 | 통과. `git add`, `git commit`, 작업 위치와 형제 폴더의 `.env` 읽기가 거부되고 `permission_denials`에 기록. `git status`는 허용 |
| 4. worktree 밖 파일 수정 거부 | 처음 초안(경로 없는 `Edit`·`Write`)은 **실패**, `../outside.txt`가 생성됨. `Edit(./**)`로 바꾼 뒤 통과. 안쪽 수정·새 파일은 허용 |
| 5. PATH | 이 PC의 새 PowerShell, Git Bash, cmd에서 `C:\Users\영주노\AppData\Roaming\npm\claude`가 보인다. Codex PowerShell에서도 CLI 2.1.326과 로그인 상태를 확인했다. 기본 샌드박스에서는 응답을 받지 못했고, 추가 실행 권한으로 파일 도구를 차단한 테스트에서 JSON 응답과 같은 세션 재개를 확인했다 |

2026-11-28 Codex가 첫 FURN- 분리 작업에서 별도 Claude worktree로 자동 호출과 세션 재개를 실행했다. 최초 호출은 지정한 파일 4개만, 리뷰 수정 호출은 테스트 파일 1개만 편집하도록 제한했다. Claude는 편집과 보고를 담당했고, Codex는 diff 검토·테스트·타입 검사·정적 빌드·커밋을 담당했다. Codex의 헤드리스 호출에는 추가 실행 권한이 필요했다.

## 전환 순서

1. **공통 출발점:** Codex가 `codex/shared-projects`와 이 규칙 커밋(`claude/agent-collaboration`)을 통합해 push하고 PR을 거쳐 main에 머지한다.
2. **CLI 검증:** Codex에서 호출과 세션 재개를 확인했다. 수정 위임에 필요한 실행 권한과 파일 범위 제한은 첫 작업에서 확인하며, 자동 호출이 불가능하면 수동 인수인계를 사용한다.
3. **첫 위임:** Codex가 지시서를 쓴다. 범위는 **공유 코드 인코딩·디코딩 분리와 기존 `FURN-` 호환성 테스트 한 건**이다. 이 PR에서 `App.tsx`의 단독 수정 담당은 Claude Code다. Codex는 이 PR이 머지될 때까지 `App.tsx` 수정을 미루고, 파일이 겹치지 않는 관리 화면 작업은 병행할 수 있다.
4. **후속:** 저장소 읽기 분리(동작 보존)와 저장 형식 검증 강화·잘못된 너비 입력 처리(동작 변경)는 별도 PR로 나눈다. 두 점 보정은 이미 `src/floorPlanCalibration.ts` 공용 모듈을 쓴다.
