# 카탈로그 공공데이터 조회 장애 대응

## 로그 확인

로컬 Vite의 `/admin`도 설정된 Supabase 프로젝트의 `catalog-lookup` Edge Function을 호출한다. 공공데이터 호출 기록은 Supabase에 남는다. `supabase functions serve`로 함수까지 로컬에서 실행하는 경우에는 그 터미널에서 런타임 로그를 확인한다. [Supabase 함수 로그 안내](https://supabase.com/docs/guides/functions/logging)

1. Supabase 대시보드에서 **Edge Functions → catalog-lookup → Logs**를 연다. 요청 목록이 별도 탭에 있는 화면에서는 **Invocations**를 연다.
2. 오류가 발생한 시각의 `POST /functions/v1/catalog-lookup`을 찾는다. CLI 출력의 `Z` 표기는 UTC이며 한국 시간은 9시간을 더한다. `OPTIONS 204`는 브라우저 사전 요청이므로 조회 결과는 이어지는 `POST`에서 확인한다.
3. 호출 로그에서 시각과 HTTP 상태를 확인한다. Supabase 호출 로그는 응답 본문을 보관하지 않으며, 현재 함수는 제공기관 오류 코드를 별도 콘솔 로그에 기록하지 않는다.
4. 제공기관 코드는 브라우저 개발자 도구의 **Network**를 연 상태에서 재현한 뒤 `catalog-lookup`의 `POST` → **Response**에서 확인한다. `upstream.code`는 공공데이터 응답 코드이고 `upstream.status`는 공공데이터 HTTP 상태다. 함수의 HTTP 상태와 따로 기록한다.

Supabase 프로젝트에 연결된 저장소 루트에서 CLI로 최근 호출 기록을 조회할 수도 있다. Supabase CLI에 프로젝트 접근 권한으로 로그인되어 있어야 한다. [Supabase CLI 로그 안내](https://supabase.com/docs/guides/observability/cli-logs)

```powershell
npx.cmd --yes supabase@3.4.0 logs --remote --service function-edge --search catalog-lookup --since 30m --limit 20 --output-format text
```

## 매매 실거래가 오류 `04`

공공데이터포털 목록 식별자는 `15126469`이며, API 경로의 `1613000`은 국토교통부 제공기관 코드다. 활용신청 화면에 표시된 기본 주소에 공식 조회 작업 `/getRTMSDataSvcAptTrade`를 붙여 호출한다. [목록 메타데이터](https://www.data.go.kr/catalog/15126469/openapi.json) · [공식 요청 URL](https://www.data.go.kr/en/data/15126469/openapi.do)

공공데이터포털의 서비스별 명세는 `04`(`HTTP_ERROR`)를 허용되지 않은 요청 방식 또는 기관 API 응답 처리 실패로 설명한다. 포털 FAQ도 제공기관 서버에서 호출이 실패할 때 이 오류가 발생한다고 안내한다. 이 명세에는 연결·응답 대기시간 초과(`05`), 파라미터 오류(`10`), 키 누락 또는 접근 거부(`20`), 호출량 제한(`22`, `23`), 차단된 IP(`29`), 미등록 키(`30`)도 따로 정의되어 있다. `04`의 문구만으로는 TLS 사용 여부나 특정 원인을 판정할 수 없다. [기본 매매 API 명세](https://www.data.go.kr/data/15126469/openapi.do) · [공공데이터포털 오류 코드 FAQ](https://www.data.go.kr/bbs/faq/selectFaqView.do?bbsId=FAQ_0000000000000214)

### 공공데이터포털 정기점검과의 시간 대조

포털은 한국시간 2026-11-27 22:00부터 2026-11-30 06:00까지 정기점검으로 일부 데이터 이용이 제한될 수 있다고 공지했다. 2026-11-28 20:18:13의 Supabase `502` 기록과 같은 날의 포털·로컬 `04` 재현은 점검 구간에 해당한다. 일부 데이터만 제한될 수 있으므로 K-apt 조회 성공과도 양립한다. 공지에 매매 실거래가 API가 개별 영향 대상으로 명시되어 있지는 않다. 점검 종료 이후 동일 HTTPS 요청을 재실행해 `04`가 사라졌는지 확인한다. [공공데이터포털 정기점검 공지](https://www.data.go.kr/bbs/ntc/selectNotice.do?originId=NOTICE_0000000005176)

### 확인 결과 · 2026-11-28

- Supabase 호출 로그에서 오후 8시 18분 9초(한국시간) `POST 200`, 오후 8시 18분 13초 `POST 502`를 확인했다. 원래 요청의 응답 본문은 보관되지 않았다.
- 재현 호출에서 K-apt 단지 검색은 성공했다. 기본 매매 API는 광진구(`11215`)와 공식 예시의 종로구(`11110`, `201801`)에서도 HTTP `200` 응답 본문에 `04`를 반환했다. 함수는 이를 `502`와 `upstream: { code: "04", status: 200 }`으로 전달했다. 페이지 크기 변경 후에도 재현됐다.
- Supabase에서 배포본 소스를 내려받아 `https://apis.data.go.kr/1613000/RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade`로 `GET`을 보내고 리다이렉트를 거부하는 것을 확인했다. 로컬 소스도 같으며 HTTPS 주소와 경로는 공식 명세와 일치한다. [공식 요청 URL](https://www.data.go.kr/en/data/15126469/openapi.do)
- PC에서 공식 종로구 예시를 인증키 없이 HTTPS와 HTTP로 각각 한 번 직접 호출했다. 두 요청 모두 리다이렉트 없이 HTTP `401`, 응답 코드 `20`, 메시지 `SERVICE_KEY_IS_NULL`을 반환했다. 이 비교는 키 누락 시의 게이트웨이 응답까지만 확인한다. 등록된 키로 PC에서 직접 호출한 결과와 실거래가 서비스의 개별 승인 상태는 확인 전이다.
- 해당 기본 매매 엔드포인트의 `04` 원인을 재현 조건과 함께 밝힌 제공기관 공지나 공개 사례는 검색에서 확인하지 못했다. 상세 매매 API도 같은 `04` 정의를 게시하고 있으며 서비스 ID와 엔드포인트가 다르다. [상세 매매 API 명세](https://www.data.go.kr/data/15126468/openapi.do)

### Supabase 실행 리전 비교 · 2026-11-28

같은 배포본과 인증 설정으로 자양우성을 검색하고, 자양우성7차 면적을 조회했다. 자동 선택과 `x-region`으로 지정한 서울·도쿄·미국 버지니아를 비교했고, 실제 실행 리전은 응답의 `x-sb-edge-region`으로 확인했다. [Supabase 리전 지정 방법](https://supabase.com/docs/guides/functions/regional-invocation)

| 지정 및 실제 실행 리전 | K-apt 단지 목록 | 기본 매매 API 기반 면적 조회 |
| --- | --- | --- |
| 자동 → 서울 `ap-northeast-2` | `200`, 4개 단지 | 함수 `502`, 제공기관 HTTP `200`과 코드 `04` |
| 지정 → 서울 `ap-northeast-2` | `200`, 4개 단지 | 함수 `502`, 제공기관 HTTP `200`과 코드 `04` |
| 지정 → 도쿄 `ap-northeast-1` | 두 번 모두 함수 `502`, 재시도 응답에서 제공기관 코드 `04` 확인 | 함수 `502`, 제공기관 HTTP `200`과 코드 `04` |
| 지정 → 미국 버지니아 `us-east-1` | `200`, 4개 단지 | 함수 `502`, 제공기관 HTTP `200`과 코드 `04` |

실거래가 공식 명세에는 호출 출발 국가 제한이 명시되어 있지 않다. 명세에서 IP 차단에 지정한 코드는 `29`다. 서울에서도 `04`가 재현되어 서울 지정만으로 면적 조회가 복구되지 않았다. Edge Function의 리전은 실행 위치이며 Supabase는 고정 송신 IP를 보장하지 않는다. [실거래가 공식 명세](https://www.data.go.kr/data/15126469/openapi.do) · [Supabase 송신 IP 문서](https://supabase.com/kb/troubleshooting/why-supabase-edge-functions-cannot-provide-static-egress-ips-for-whitelisting-3d78b0)

### 공공데이터포털 직접 재현

사용자가 공식 **활용명세**의 HTTPS 호출 화면에서 인증키를 직접 입력해 실행했다. 브라우저의 요청 URL에서 `LAWD_CD=11110`, `DEAL_YMD=201801`과 `serviceKey` 파라미터가 전송됐음을 확인했다. 포털 요청에는 `pageNo`, `numOfRows`가 없었다. [공식 활용명세](https://www.data.go.kr/data/15126469/openapi.do)

HTTP 상태는 `200`이었고 XML 본문은 `OpenAPI_ServiceResponse`의 `errMsg=HTTP_ERROR`, `returnReasonCode=04`였다. Supabase를 거치지 않은 공식 호출에서도 같은 오류가 재현됐다.

사용자가 이 PC의 Git Bash에서 같은 종로구 예시를 직접 실행한 결과도 HTTP `200`, 코드 `04`, 메시지 `HTTP_ERROR`였다. 거래 건수 필드는 응답에 없었다.

### 같은 PC에서 최근 계약월과 K-apt 비교 · 2026-11-28

사용자가 허용한 방식으로 `.env`를 요청을 실행하는 Node 프로세스에만 로드했다. 같은 `MOLIT_SERVICE_KEY`로 공식 HTTPS API를 직접 호출했다.

| 요청 | HTTP 상태 | 응답 코드 | 거래 또는 단지 건수 |
| --- | --- | --- | --- |
| 매매 · 종로구 `11110` · 2018년 1월 | `200` | `04` (`HTTP_ERROR`) | 미포함 |
| 매매 · 종로구 `11110` · 2026년 9월 | `200` | `04` (`HTTP_ERROR`) | 미포함 |
| 매매 · 광진구 `11215` · 2026년 9월 · 페이지 크기 10 | `200` | `04` (`HTTP_ERROR`) | 미포함 |
| K-apt · 서울 단지 목록 | `200` | `00` | 3,422 |

기본 매매 오류는 예시 계약월과 최근 계약월, 두 지역에서 재현됐다. K-apt 성공으로 같은 PC와 키에서 공공데이터 게이트웨이와 단지 목록 서비스가 응답하는 것을 확인했다.

### 추가 직접 호출과 등록 대체 경로

- 사용자가 요청한 1회 로컬 HTTP 비교에서도 종로구 공식 예시(`11110`, `201801`)는 `200 / 04`(`HTTP_ERROR`)였다. 리다이렉트와 거래 건수 필드는 없었다. 앞서 같은 키와 파라미터로 확인한 HTTPS 결과와 일치했다.
- 종로구의 요청 표 예시 `201512`는 `Accept: application/xml`과 기본 `Accept`에서 모두 `200 / 04`였다. 2026년 10월도 `200 / 04`였다. 가짜 키를 넣은 대조 요청은 `403 / 30` (`SERVICE_KEY_IS_NOT_REGISTERED_ERROR`)이었다. [공식 요청 표](https://www.data.go.kr/en/data/15126469/openapi.do)
- 기존 Edge Function 테스트에서 일부 계약월 실패와 제공기관 오류 응답 처리를 검증했다. 등록 화면 코드에서는 단지명·주소·타입·전용면적을 직접 입력할 수 있다. 실제 도면 업로드는 이 진단에서 수행하지 않았다.
- 사용자가 공유한 활용신청 화면에서 기본 매매 서비스 개발계정 상태가 **승인**, 활용기간이 **2026-04-21~2028-04-21**로 표시됨을 확인했다. 제공기관 내부 원인은 미확인이다. 사용자 요청에 따라 제공기관 문의는 진행하지 않는다.
