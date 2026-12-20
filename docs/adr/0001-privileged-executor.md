# ADR 0001 — Privileged Executor (Phase 1)

- 상태: 제안(Proposed) — 구현 전 독립 보안 검토 대상
- 범위: Phase 1 완료 조건 9개. Phase 2 항목은 "후속"으로만 표기한다.
- 표기: `<run-user>` = Cezar·에이전트·기존 봇이 도는 실행 계정, `<admin-user>` = 새 관리자 계정.
  공개 저장소이므로 호스트 고유 정보(계정명·그룹 구성·sudoers 등)는 이 문서에 넣지 않는다.

## 1. 맥락

- Cezar와 하위 에이전트, 기존 Discord 봇은 모두 같은 `<run-user>`의 systemd **user** 서비스(linger)로 돈다.
  같은 uid이므로 서로의 파일·환경변수·자격증명(봇 토큰 포함)을 읽고 쓸 수 있다. **같은 신뢰 영역**이다.
- 따라서 기존 봇이 띄운 "승인" 결과를 그대로 믿는 실행기는, 에이전트가 봇 토큰이나 봇 코드·DB를 이용해 승인을 위조하는 순간 무력화된다.
- 일반적인 root 동등 경로(관리자 그룹 + 비밀번호 sudo, docker/lxd 그룹, polkit admin 그룹)가 실행 계정에 남아 있으면
  실행기를 아무리 잘 만들어도 "기존 권한을 통한 우회 불가" 조건을 충족할 수 없다.

## 2. 결정 요약

| # | 결정 | 채택하지 않은 대안 |
|---|---|---|
| D1 | **계정 분리**: `<admin-user>` 신설(관리자 그룹), `<run-user>`에서 root 동등 그룹(sudo/admin, docker, lxd) 제거 | 실행 계정 유지 + 비밀번호 sudo 유지 → 관리자가 같은 계정 셸에서 비밀번호를 입력하면 에이전트가 가로챌 수 있음(셸 rc·PATH·alias 변조) |
| D2 | **root 실행기 `privexecd`**: system 서비스, 네트워크 없음(AF_UNIX만), 외부 의존성 0(Node 내장 모듈만), root 소유 경로에서 root 소유 런타임으로 실행 | 특정 명령 NOPASSWD sudoers + 비특권 데몬 → 데몬(네트워크 노출) 탈취 시 승인 없이 sudoers 명령 실행. 후속 검토 가능 |
| D3 | **별도 승인 서비스 `privexec-approver`**: 전용 시스템 계정, **별도 Discord 애플리케이션(봇) 토큰**, root 소유 설치본 | 기존 봇이 카드 표시·결정 전달 → 봇 토큰을 실행 계정이 읽을 수 있어 위조 가능. TOTP 모달 → 손상된 봇이 다른 요청으로 바꿔치기 가능 |
| D4 | 정책은 root 소유 JSON 허용 목록, **명령 ID + 검증된 인자**만 받음, 셸 미경유 `execFile` | 자유 문자열 명령 + 정규식 필터 → 우회 쉬움 |
| D5 | 승인 = 실행기가 발급한 요청에만 유효, **요청 해시 결합 + 단일 상태 전이 + TTL** | 승인 토큰 발급 방식 → 저장·재사용 위험 |
| D6 | 감사 = root 소유 해시 체인 JSONL + journald 사본 | DB 전용 → 변조 탐지 어려움 |
| D7 | Kill Switch = 실행기 상태 플래그(누구나 켬, 관리자·승인자만 끔) + `systemctl stop` 하드 스톱 | 서비스 중지만 → 재부팅 시 자동 재개 |

### 기존 자산 재사용 (다시 만들지 않는 것)

이 저장소의 기존 승인 기능은 **Cezar의 merge-pr 카드**를 Discord 버튼으로 승인·거절한다. 재사용 범위:

- `src/discord/access.ts`의 행위자 검증(봇 차단·길드·소유자·채널·메시지 채널 재확인, 매 상호작용마다 재평가) → 승인자 allowlist용으로 일반화해 공유
- custom id 형식·파서 패턴(`appr:v1:<op>:<id>`, 길이·문자 검증) → `pxa:v1:<op>:<requestId>`로 동일 규칙
- `KeyedQueue`(요청별 직렬화), SQLite(`node:sqlite`) 저장 패턴, 카드 렌더(`render.ts`의 안전 텍스트 처리)
- 만료 판정 로직(`maxAgeMs`) 패턴 — 단 **최종 판정은 실행기 시계 기준**

재사용은 **코드(라이브러리) 수준**이다. 승인 판정은 기존 봇 프로세스가 아니라 별도 계정·별도 토큰의 approver가 한다.
기존 봇은 변경하지 않는다(기존 서비스 유지 조건). 기존 봇에 알림만 미러링하는 기능은 후속.

## 3. 구성

```
 <run-user> 영역 (신뢰 안 함)              root/전용계정 영역 (신뢰)
 ┌───────────────────────┐   req.sock    ┌──────────────────────┐ approver.sock ┌───────────────────────┐
 │ Cezar / 에이전트        │──────────────▶│ privexecd (root)      │◀────────────▶│ privexec-approver      │──▶ Discord
 │  privexec CLI          │  (0660 group  │  정책 판정·상태·실행   │ (0660 group   │ (system user, 별도 봇) │   (별도 앱)
 │ 기존 Discord 봇(변경無) │  privexec-req)│  감사·Kill Switch      │ privexec-appr)│  카드·버튼·승인자 검증 │
 └───────────────────────┘               └──────────────────────┘               └───────────────────────┘
```

| 구성요소 | 실행 계정 | 위치(모두 root 소유, 0755/0644) | 비고 |
|---|---|---|---|
| `privexecd` | root (system unit) | `/opt/privexec/<release>/executor/` | `RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any`, `ProtectHome=yes`, `PrivateTmp=yes` |
| `privexec-approver` | `privexec-approver` (system user, nologin) | `/opt/privexec/<release>/approver/` | 네트워크 허용, `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=yes` |
| `privexec` CLI | 호출자(`<run-user>`) | `/usr/local/bin/privexec` → `/opt/privexec/current/cli` | 소켓 클라이언트일 뿐, 권한 없음 |
| 런타임 | — | 배포판 `nodejs` 패키지(`/usr/bin/node`) | **사용자 홈의 nvm node를 root가 실행하면 안 됨**(실행 계정이 쓸 수 있음) |
| 정책 | — | `/etc/privexec/policy.json` (root 0644) | |
| 승인자 설정·토큰 | — | `/etc/privexec/approver.env` (root:privexec-approver 0640) | 실행 계정 읽기 불가 |
| 상태·감사 | — | `/var/lib/privexec/` (root 0700) | `state.db`, `audit.jsonl`, `killswitch` |
| 소켓 | — | `/run/privexec/req.sock`(root:privexec-req 0660), `/run/privexec/approver.sock`(root:privexec-approver 0660) | 디렉터리 0755 root |

요청자 인증은 소켓 파일 권한(그룹)으로 한다. Node는 `SO_PEERCRED`를 노출하지 않으므로 peer uid 검사는 후속(네이티브 애드온 없이).
`<run-user>`를 `privexec-req` 그룹에 추가하고 user manager를 재시작(재부팅)해야 적용된다.

### 흐름

1. 에이전트: `privexec run <commandId> [--arg k=v ...] [--reason "..."] [--wait 600]`
2. `privexecd`: Kill Switch 확인 → 정책 조회(없으면 `deny`) → 인자 검증 → 정규화 argv 계산 →
   `requestHash = sha256(policyVersion ‖ commandId ‖ canonicalArgv)` → 요청 기록(`pending`/`auto`) → 감사
3. tier `auto`: 즉시 실행. tier `approve`: approver에 `{requestId, requestHash, commandId, argv, reason, requester, expiresAt}` 전송
4. approver: 승인 채널에 카드 게시(명령 전체 argv·사유·만료 시각·해시 앞 12자) + 승인/거절 버튼
5. 버튼: approver가 `봇 아님 ∧ 길드 ∧ 승인 채널 ∧ 메시지 채널 ∧ userId ∈ 승인자 allowlist` 재검증 →
   `{requestId, requestHash, decision, approverId, interactionId}`를 실행기에 전달
6. `privexecd`: `pending` ∧ 미만료 ∧ `requestHash` 일치 ∧ `interactionId` 미사용 ∧ Kill Switch off일 때만
   **하나의 트랜잭션**으로 `pending → approved → running` 전이 후 실행. 그 외는 거부·감사
7. 실행 결과(exit code, stdout/stderr 앞 16KiB) 기록 → CLI와 Discord 카드에 반영 → 상태 `succeeded|failed`

## 4. 승인 신뢰 경계 (왜 위조할 수 없는가)

| 위조 시도(실행 계정 권한) | 막는 근거 |
|---|---|
| 정책·실행기·approver 코드·런타임 변경 | 전부 root 소유, 실행 계정 쓰기 불가. 런타임도 시스템 경로. 설치 시 쓰기 가능 경로 검사 |
| 승인 기록·상태 DB 변조 | `/var/lib/privexec` root 0700 |
| approver 사칭(approver.sock 접속) | 소켓 그룹 `privexec-approver`에 실행 계정 없음 |
| Discord 승인 위조 | approver 토큰은 실행 계정이 읽을 수 없음. 기존 봇 토큰으로는 approver 앱의 버튼 상호작용을 받을 수 없음. 버튼 클릭 주체는 Discord가 인증 |
| 기존 봇에 승인 버튼을 그려 사용자를 속임 | approver 카드는 **별도 봇 이름·아바타·전용 채널**. 승인자는 approver 봇 카드에서만 결정(운영 수칙) |
| 승인된 요청 재사용·다른 명령에 대입 | 상태 단일 전이, `requestHash` 결합, `interactionId` 1회 |
| 만료 후 승인 | 실행기 시계 기준 TTL(기본 10분) |
| 기존 권한으로 root 획득 | D1 계정 분리, docker/lxd 그룹 제거, polkit admin 그룹에서 제외 — 검증 테스트로 확인(§9) |
| 관리자 비밀번호 가로채기 | 관리자는 `<admin-user>`로만 로그인(실행 계정 셸에서 sudo 금지) |
| 실행 명령 자체를 통한 탈출 | 허용 목록에 셸·편집기·임의 스크립트 금지, 인자 패턴 제한, `--` 강제, 실행 파일 root 소유·비쓰기 확인 |

잔여 위험: approver 프로세스(네트워크·discord.js) 탈취 시 **이미 대기 중인** 요청만 승인 가능(새 요청은 req.sock 필요, 실행 계정과 결탁해야 함).
승인자 Discord 계정 탈취 → 2단계 인증 필수(운영 수칙). root 자신·커널 취약점은 범위 밖.

## 5. 정책

```json
{
  "version": 1,
  "approval": { "ttlSec": 600, "approverIds": ["<discord-user-id>"], "guildId": "<id>", "channelId": "<id>" },
  "commands": [
    { "id": "selftest.whoami", "tier": "auto",    "argv": ["/usr/bin/id"], "timeoutSec": 10 },
    { "id": "apt.update",      "tier": "auto",    "argv": ["/usr/bin/apt-get", "update"], "timeoutSec": 300 },
    { "id": "selftest.approve","tier": "approve", "argv": ["/usr/bin/id", "-u"], "timeoutSec": 10 },
    { "id": "apt.install",     "tier": "approve", "argv": ["/usr/bin/apt-get", "install", "-y", "--", "{pkg}"],
      "params": { "pkg": { "pattern": "^[a-z0-9][a-z0-9+.-]{1,62}$" } }, "timeoutSec": 900 },
    { "id": "apt.upgrade",     "tier": "approve", "argv": ["/usr/bin/apt-get", "upgrade", "-y"], "timeoutSec": 1800 },
    { "id": "svc.restart",     "tier": "approve", "argv": ["/usr/bin/systemctl", "restart", "--", "{unit}"],
      "params": { "unit": { "enum": ["<허용 system unit 목록>"] } }, "timeoutSec": 120 },
    { "id": "host.reboot",     "tier": "approve", "argv": ["/usr/bin/systemctl", "reboot"], "timeoutSec": 30 }
  ]
}
```

- 등급: `auto`(즉시 실행) / `approve`(Discord 승인 필요) / 목록에 없음 = **금지**. 명시적 `deny`도 허용(문서화용).
- 인자: 자리표시자 `{name}`은 **argv 원소 전체**만 대체(부분 치환 금지), `pattern`(앵커 필수) 또는 `enum`. 선택 인자·가변 개수는 후속.
- 실행: `execFile`(shell: false), `env = { PATH=/usr/sbin:/usr/bin:/sbin:/bin, LANG=C.UTF-8, DEBIAN_FRONTEND=noninteractive }`, `cwd=/`, stdin 닫음, 시간 제한 후 SIGTERM→SIGKILL, 동시 실행 1.
- 정책 로드 시 검증: 실행 파일 절대경로·root 소유·group/other 쓰기 불가·심볼릭 링크 해석 후 재검사. 실패하면 해당 항목 비활성 + 감사.
- 금지 원칙(정책 리뷰 체크리스트): 셸·인터프리터(`sh`, `bash`, `python`, `node`…), 편집기, `sudo`/`su`/`pkexec`, `usermod`/`gpasswd`/`passwd`, `/etc/sudoers*`·`/etc/privexec*`·polkit 수정, `docker`/`lxc`, 임의 경로 파일 쓰기, 실행 계정이 쓸 수 있는 파일을 인자로 받는 명령.
- 정책 변경은 `<admin-user>`가 파일을 수정하고 `systemctl reload privexecd`(정책 해시 감사 기록). Discord에서 정책 변경은 후속.

## 6. 일회성 승인·만료·재전송 방지

- `requestId` = 128bit 랜덤(base64url), 실행기만 발급. `requestHash`가 카드·결정·실행 사이를 묶는다.
- 상태 머신(실행기 SQLite, 트랜잭션): `pending → approved → running → succeeded|failed`, `pending → rejected|expired|killed`. 종결 상태에서 되돌림 없음.
- `interactionId` UNIQUE. 같은 요청에 두 번째 결정 → 거부·감사.
- TTL: 실행기가 `expiresAt` 이후 결정을 거부하고 주기 스윕으로 `expired` 전이. approver는 만료 시 버튼 비활성(표시용).
- 재시작: 기동 시 `running`으로 남은 요청은 `failed(interrupted)`로 종결(재실행 금지), `pending`은 TTL 유지.

## 7. 감사·Kill Switch

- 감사: `/var/lib/privexec/audit.jsonl`(root 0600), 레코드 = `{ts, event, requestId, commandId, argv, requester, approverId, result, prevHash, hash}`.
  `hash = sha256(prevHash ‖ record)` 체인 + 같은 내용을 journald(`SYSLOG_IDENTIFIER=privexecd`)에 기록. `privexec audit verify`로 체인 검증.
  실행 계정은 쓰기 불가(읽기는 journald 경유 가능할 수 있음 — 비밀값을 감사에 넣지 않는다).
- Kill Switch:
  - 켜기: `privexec kill`(실행 계정 포함 req 소켓 접근자 누구나 — 멈추는 방향만), Discord `/privexec kill`(승인자), `sudo privexec-ctl kill`.
  - 효과: 파일 플래그 `/var/lib/privexec/killswitch` 생성 → 새 요청 거부, `pending` 전부 `killed`, 실행 중 프로세스 그룹 SIGTERM. **재부팅해도 유지**.
  - 끄기: `sudo privexec-ctl resume`(관리자) 또는 Discord `/privexec resume`(승인자, 확인 버튼). 실행 계정은 끌 수 없다.
  - 하드 스톱: `sudo systemctl stop privexecd privexec-approver` (+ `disable`).

## 8. 설치·롤백

설치 원본 무결성: 실행 계정이 쓸 수 있는 작업 폴더의 산출물을 root가 그대로 설치하면 그 자체가 우회 경로다.
`install.sh`는 **root로** 공개 저장소를 지정 커밋 SHA로 임시 root 소유 디렉터리에 clone → `git rev-parse HEAD` 일치 확인 →
`npm ci --ignore-scripts && npm run build`(빌드는 `privexec-approver` 계정, 결과는 root 소유로 복사) → `/opt/privexec/<sha>/` 설치 → `current` 심볼릭 링크 교체.
관리자는 실행 전 커밋 SHA가 병합된 PR의 SHA와 같은지 GitHub에서 직접 확인한다.

설치 스크립트가 하는 일(관리자 1회 실행):
1. `nodejs` 패키지 설치(없을 때), 시스템 계정·그룹 `privexec-approver`, 그룹 `privexec-req` 생성
2. 소스 검증·빌드·설치(위), `/etc/privexec/{policy.json,approver.env}` 생성(없을 때만, 토큰은 관리자가 직접 입력·파일에만 저장)
3. systemd unit 2개 설치·`enable --now`, `<run-user>`를 `privexec-req`에 추가
4. 자가 검증: 소켓 권한, 소유권, `selftest.whoami` 실행

롤백(`rollback.sh`): `disable --now` 두 서비스 → unit 삭제 → `current`를 이전 릴리스로 되돌리거나 `/opt/privexec` 제거 →
`<run-user>`를 `privexec-req`에서 제거 → `/var/lib/privexec`는 보관(감사 보존, `--purge` 시에만 삭제).
계정 분리(D1) 롤백은 별도 절차(§10 사용자 명령 참조).

## 9. 검증 계획 (실환경)

| 완료 조건 | 테스트 |
|---|---|
| 1 허용 작업 자동 실행 | 실행 계정으로 `privexec run selftest.whoami` → `uid=0` 출력, 감사 기록 |
| 2 Discord 승인 | `privexec run selftest.approve` → approver 카드 표시 → 승인 → 실행 |
| 3 승인 후 실제 실행 | `apt.install` 또는 `svc.restart`(무해한 대상)로 실제 상태 변화 확인 |
| 4 거절·만료 미실행 | 거절 → `rejected`·미실행 / TTL 60초 테스트 정책으로 만료 후 클릭 → 거부 / 같은 버튼 재클릭·다른 요청 ID 대입 → 거부 |
| 5 우회 불가 | 실행 계정으로: `sudo -n true`·`sudo -l`(실패), `pkexec true`(인증 요구), `docker ps`·`sg docker -c 'docker ps'`(실패), lxd 소켓(없음), `/etc/privexec`·`/opt/privexec`·`/var/lib/privexec` 쓰기(실패), `approver.env` 읽기(실패), `approver.sock` 접속(실패), 정책에 없는 commandId·패턴 위반 인자·`;`·`$( )` 포함 인자(거부), 기존 봇 토큰으로 approver 버튼 이벤트 수신 시도(불가), 루트 authorized_keys에 실행 계정 키 없음 확인, root가 실행하는 경로 중 실행 계정 쓰기 가능 파일 탐색(0건) |
| 6 재부팅 후 동작 | 재부팅 → 두 서비스 active, 1·2 재실행, Kill Switch 상태 유지 확인 |
| 7 에이전트·모델 무관 | Claude·Codex 각각의 세션에서 같은 CLI 호출 성공(인터페이스는 CLI+소켓뿐) |
| 8 기존 서비스·인증 유지 | 기존 봇·Cezar active, 기존 merge 승인 카드 동작, GitHub wrapper·SSH agent 동작, 관리자 계정 로그인·`sudo -v` |
| 9 감사·Kill Switch | `privexec audit verify` OK, 감사 줄 수동 변조 사본에서 verify 실패, kill → 요청 거부·대기 요청 killed → 재부팅 후에도 유지 → 실행 계정 resume 실패 → 관리자 resume 성공 |

## 10. 구현 작업 분해 (다음 단계, Codex)

공통 원칙: 실행기·CLI는 Node 내장 모듈만 사용. 각 단위는 vitest 단위 테스트 포함.

| 단위 | 파일 | 내용 |
|---|---|---|
| T1 프로토콜 | `src/privexec/protocol.ts` | 줄 단위 JSON 메시지 스키마·검증, `canonicalArgv`, `requestHash`, 크기 제한(64KiB) |
| T2 정책 | `src/privexec/policy.ts` | 로드·스키마 검증·자리표시자 치환·실행 파일 소유권 검사 |
| T3 상태·감사 | `src/privexec/store.ts`, `audit.ts` | SQLite 상태 머신(트랜잭션 전이, interactionId UNIQUE), 해시 체인 JSONL + verify |
| T4 실행기 | `src/privexec/executor/main.ts`, `runner.ts`, `killswitch.ts` | 두 소켓 서버, 판정, `execFile` 실행·타임아웃, 재시작 복구, Kill Switch |
| T5 CLI | `src/privexec/cli.ts` | `run/status/kill/audit verify`, `--wait`, 종료 코드 규약 |
| T6 approver | `src/privexec/approver/main.ts`, `card.ts` | discord.js 클라이언트(별도 토큰), 카드·버튼(`pxa:v1:`), `access.ts` 공유 검증(승인자 allowlist로 일반화), `/privexec kill|resume` |
| T7 배포 | `deploy/privexec/{privexecd.service,privexec-approver.service,policy.example.json,install.sh,rollback.sh,privexec-ctl}` | 하드닝 옵션 포함 unit, 설치 원본 SHA 검증, 멱등 설치·롤백 |
| T8 문서 | `docs/privexec.md` | 운영 수칙(승인자 2FA, 관리자 계정 사용), 에이전트용 사용법 한 페이지 |
| T9 테스트 | `test/privexec-*.test.ts` | 정책 우회 입력, 재전송·만료·해시 불일치, Kill Switch, 재시작 복구 |

권장 순서: T1→T2→T3→T4·T5(병렬 가능)→T6→T7→T8·T9. T6만 discord.js 의존.

## 11. 후속 (Phase 2, 이번 범위 아님)

Discord 관리 명령 확장, 승인·실행 이력 조회 UI, 위험 등급 세분화, 에이전트별 권한·실행 횟수 관리,
장애 복구·모니터링 고도화, 다중 서버 지원. 그 밖에: peer uid(`SO_PEERCRED`) 검증, 정책의 선택·가변 인자, 기존 봇 알림 미러링,
감사 원격 보관(외부 append-only 저장소).
