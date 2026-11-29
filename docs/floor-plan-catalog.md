# 등록 도면 검색과 관리

PlacePlane 왼쪽 상단의 **단지 검색**에서 Supabase에 등록한 단지명이나 주소를 검색한다. 검색 결과에서 전용면적과 타입을 확인하고 **이 도면 사용**을 누르면 기존 가구를 유지한 채 도면을 바꾼다. 새로 등록한 도면은 등록 보정값이 자동 적용된다. 보정값이 비어 있는 과거 등록 도면은 정밀 캘리브레이션을 안내한다.

**로컬 초안**은 프로젝트를 만들기 전 이 브라우저에서 편집하는 상태다. **공유 프로젝트**는 링크로 열 수 있는 서버 저장 상태다. 두 상태 모두 등록 도면에서 정밀 캘리브레이션을 다시 할 수 있다. 맞춤 보정값은 도면별로 각각 브라우저와 프로젝트에 저장되며, 같은 도면을 다시 적용할 때 등록 보정값보다 먼저 사용한다. 로컬 초안에서 프로젝트를 만들 때는 현재 도면에 적용했던 맞춤 보정값만 프로젝트에도 담는다.

## 카탈로그 관리 화면

로컬에서는 `/admin`으로 접속한다. 정적 배포에서는 `/PlacePlane/admin/`을 사용한다. 로그인 없이 목록을 열 수 있다. 단지명과 주소가 같은 행을 묶어서 표시하고, 단지 항목을 펼치면 등록 타입, 전용면적, 실제 너비와 공개 도면 이미지 링크를 볼 수 있다.

### 등록 단지 정보 수정

운영자로 로그인한 뒤 **등록 단지**에서 해당 단지를 펼치고 **단지 수정**을 누른다. 단지명이나 선택 항목인 주소를 수정해 **단지 정보 저장**을 누르면 그 단지에 속한 모든 등록 도면에 적용된다. 동일한 단지명과 주소가 이미 등록되어 있으면 저장할 수 없다. 주소가 없는 단지는 단지명으로 묶이고 검색된다.

### 등록 단지 삭제

운영자로 로그인한 뒤 해당 단지를 펼쳐 **단지 삭제**를 누른다. 확인 창에서 삭제할 단지와 도면 수를 확인한다. 해당 단지의 모든 도면이 공개 검색에서 제거된다. 저장된 공유 프로젝트가 사용하는 도면 사본은 프로젝트에 남는다. 파일 정리가 완료되지 않으면 관리자 화면에 안내가 표시된다.

## 도면 등록

관리 화면 상단의 **운영자 로그인**을 눌러 이메일과 비밀번호로 로그인한 뒤 **도면 등록**을 펼친다. 단지명, 타입, 전용면적과 공개 배포 권한이 있는 이미지를 입력한다. 단지 주소는 선택 사항이다. 주소를 입력하면 같은 이름의 단지를 구분하거나 주소로 검색할 수 있다. 미리보기에서 두 점 보정을 완료한 뒤 **공개 도면 등록**을 누르면 목록이 갱신된다. 등록 응답이 끊겼다면 같은 탭에서 정보를 그대로 두고 다시 시도한다.

### 이미지 전체 실제 너비 보정

1. 도면 이미지를 선택하고 미리보기에서 **두 점으로 너비 보정**을 누른다.
2. 길이를 아는 선분의 시작점과 끝점을 선택한다. 키보드는 방향키로 이동하고 Enter로 점을 선택한다.
3. 두 점 사이의 실제 길이와 단위(mm 또는 cm)를 입력하고 **너비 적용**을 누른다. 계산된 이미지 전체 너비가 mm로 채워지고, 도면 등록 시 함께 저장된다.

등록 폼에서는 두 점으로 보정한 너비를 표시한다. 도면 이미지를 교체하면 새 이미지에서 다시 보정해야 한다.

### 단지명·주소·면적 불러오기

시·도와 단지명으로 K-apt 단지를 찾아 선택한다. 해당 단지명과 법정동이 일치하는 최근 6개월 거래에서 지번별 전용면적을 모아 보여준다. 면적을 선택하면 등록 폼에 지번 주소와 면적이 채워진다. 면적은 소수 여섯째 자리까지 저장한다. 타입은 도면을 확인해 입력한다. 거래에서 해당 단지를 찾지 못하면 주소와 면적을 직접 입력할 수 있다. [공동주택 단지 목록 API](https://www.data.go.kr/data/15057332/openapi.do), [아파트 매매 실거래가 API](https://www.data.go.kr/data/15126469/openapi.do)

외부 조회는 운영자 로그인으로 호출하는 `catalog-lookup` Edge Function에서 처리한다. Supabase Dashboard의 **Edge Functions → Secrets**에 두 서비스에서 승인된 일반 인증키를 `MOLIT_SERVICE_KEY`로 추가한다. 인코딩 또는 디코딩 키를 사용할 수 있다. 로컬 Edge Function을 테스트할 때는 Git에서 제외한 `.env.public-data.local`에 같은 이름으로 저장하고 `supabase functions serve catalog-lookup --env-file .env.public-data.local`을 사용한다. Vite 브라우저 빌드에는 이 변수를 전달하지 않는다. [Edge Function Secret 안내](https://supabase.com/docs/guides/functions/secrets)

공공데이터 조회 실패 시에는 [로그 확인 및 장애 대응](catalog-lookup-troubleshooting.md)을 참고한다.

`npm run dev`로 연 로컬 어드민은 `.env.local`의 Supabase URL과 공개 키로 배포된 Edge Function을 호출한다. 이 경우 공공데이터 인증키는 Supabase Secret에만 두면 된다. `.env.public-data.local`은 Edge Function 자체를 PC에서 실행하는 경우에만 쓴다.

### 운영자 계정 설정

1. 카탈로그가 설치된 Supabase 프로젝트에 [등록 권한 마이그레이션](../supabase/migrations/20261128020000_floor_plan_catalog_registration.sql)을 적용한다.
2. Supabase Dashboard의 **Authentication → Users**에서 운영자가 사용할 이메일·비밀번호 계정을 준비한다.
3. SQL Editor에서 다음 문장의 UUID를 운영자 계정 ID로 바꿔 실행한다. 역할이 적용되려면 관리 화면에서 다시 로그인한다.

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
  || '{"catalog_operator": true}'::jsonb
where id = '<운영자 사용자 UUID>'::uuid;
```

등록 권한은 Supabase가 발급한 토큰의 `app_metadata`를 기준으로 DB와 Storage에서 검사한다. 관리 화면은 토큰을 열린 탭의 메모리에 유지한다. 권한을 회수하려면 운영자 계정의 메타데이터에서 `catalog_operator`를 제거한다. 이미 발급된 토큰에는 만료까지 이전 권한이 남을 수 있다. [Supabase RLS의 JWT 권한 안내](https://supabase.com/docs/guides/database/postgres/row-level-security)

### Dashboard에서 직접 등록

1. 공개 배포가 가능한 도면을 Supabase **Storage → catalog-floor-plans**에 올린다. 파일은 20MiB 이하 PNG, JPG, WebP, GIF를 사용한다. 폴더명과 파일명에는 영문, 숫자, 하이픈, 밑줄을 쓰고 확장자는 소문자로 작성한다.
2. **Table Editor → floor_plan_catalog**에 단지와 평형 정보를 한 행 입력한다. `complex_name`은 단지명, `address`는 선택 주소, `exclusive_area_m2`는 전용면적, `plan_type`은 타입이다.
3. `image_path`에는 버킷 내부 경로를 입력한다. 보정으로 확인한 원본 이미지 전체의 실제 너비를 `real_width_mm`에 mm 단위로 입력해야 새 도면을 등록할 수 있다.

등록된 목록과 도면 이미지는 공개 검색에 사용된다. 가족 공유 프로젝트의 도면은 별도의 비공개 버킷에서 관리한다. 등록 데이터는 배포 없이 검색에 반영된다. 30개를 초과하면 처음 30개를 표시한다.

## 짧은 회귀 검증

연결한 DB에 카탈로그 마이그레이션이 적용된 상태에서 `npx.cmd --yes supabase@3.4.0 db query --remote --file scripts/check-floor-plan-catalog.sql --yes`를 실행한다. 단지명과 주소 검색, 빈 입력, 검색어의 특수문자 처리, 공개 읽기 권한을 확인한다. 검증용 행은 검사 문 안에서 롤백된다.

도면 등록 권한은 두 카탈로그 마이그레이션을 적용한 테스트 DB에서 [등록 권한 검사 SQL](../scripts/check-floor-plan-registration.sql)을 실행해 확인한다. 운영자와 일반 사용자의 쓰기 권한, 업로드 소유자 일치, 익명 목록 조회를 검사하고 테스트 행을 롤백한다.

단지 수정은 [단지 수정 검사 SQL](../scripts/check-floor-plan-complex-edit.sql)로 확인한다. 권한, 기존 단지와의 충돌, 여러 도면의 일괄 수정, 재시도, 공개 검색을 검사하고 테스트 행을 롤백한다.
