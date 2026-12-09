# 루팡 서버 수집기

공유 저장소 main 0c60b58의 반품마켓·골드박스·판매자특가 엔진과 로컬 571a50b의 서버 동기화를 사용합니다.

## 운영 데이터베이스

### PC에서 HTTPS로 받기

운영 사이트의 `collector/`에 `server/collector/` PHP 파일을 설치합니다. 상위 사이트의 `config.php`가 웹 루트 밖의 쓰기 가능한 `private_dir`을 지정해야 합니다. 이 디렉터리에 서로 다른 업로드용·작업자용 토큰의 SHA-256 해시를 각각 `desktop-upload.sha256`, `desktop-worker.sha256`로 놓습니다. PHP는 인증 후 비공개 대기열에만 씁니다.

작업자 토큰 원문은 NAS 수집기의 데이터 볼륨에 `.desktop-upload-worker`로 놓고 작업자 계정만 읽게 합니다. `returnpick-inbox`가 대기열에서 파일을 가져와 MariaDB 커밋 후 수신 확인을 반환합니다. PC에는 업로드용 토큰만 설정합니다. 설치본과 Git에는 두 토큰을 포함하지 않습니다.

운영 NAS의 `returnpick-db`는 MariaDB 11.4입니다. 수집기는 전용 계정과 공유 소켓으로 연결합니다. MariaDB의 TCP 리스너는 꺼져 있습니다. DB 데이터는 NAS의 `/docker/returnpick-db/storage`에 보관합니다.

- `returnpick.collection_runs`에는 상품군, 수집 시각(UTC), 완료 여부와 수집 건수가 저장됩니다.
- `returnpick.price_observations`에는 회차별 상품·옵션 식별값, 표시가, 반품 최저가, 원래 가격과 원본 상품 정보가 저장됩니다. 확인되지 않은 가격은 NULL입니다.
- `returnpick.current_products`는 상품군별 마지막 완료 목록입니다. 부분 수집 결과는 이력으로만 조회됩니다. 공식 API의 상품 단위 관측은 `partners_goldbox`로 구분합니다.

같은 상품군·완료 상태·수집 시각은 한 회차로 처리합니다. 이전 회차가 뒤늦게 들어와도 가격 이력에는 남습니다. JSON 파일은 접수, 저장 실패 재시도, 기존 파일 소비자를 위한 용도로 계속 사용합니다. `pending-db`에 보관된 배치는 DB 저장이 완료된 후 제거합니다. 공개 웹 목록 게시 및 고객 푸시는 독립적으로 동작합니다.

구형 DSM 배포에서 드라이버를 만들려면 `npm ci --prefix runner` 후 `npm run bundle:db --prefix runner`를 실행합니다. 생성한 `runner/mysql-driver.cjs`를 앱 파일과 함께 둡니다. NAS에서 앱 계정 암호 파일은 데이터 디렉터리의 `.mariadb-password`이고 DB 전용 설정은 `returnpick.cnf` 및 `returnpick-db.synology.json`입니다.

## 브라우저 수집

별도 Compose 설치에서는 `.secrets/db_user`와 `.secrets/db_root`에 서로 다른 난수 암호를 준비합니다. 저장소 루트의 `docker compose up -d --build`로 시작합니다. 세 목록을 한 번에 하나씩 확인하고 종료 후 해당 목록은 1시간 뒤부터 다시 확인합니다. 승인된 목록만 선택하려면 `RP_SOURCES`에 쉼표로 구분한 이름을 지정합니다. 브라우저를 실행하려면 컨테이너에서 Chromium 샌드박스가 지원되어야 합니다.

볼륨의 `<상품군>/checkpoint.json`은 중간 관측이고 `latest-complete.json`은 완료된 전체 관측입니다. 접속 거부는 `state.json`에 보관합니다. 401·403은 재시작해도 자동으로 재요청하지 않습니다. 429는 적어도 한 시간과 Retry-After 중 더 긴 시간을 기다립니다. 일시정지 해제는 공급처에서 접근을 허용한 뒤 해당 목록의 상태 파일을 백업·이동하여 진행합니다.

`RP_SERVER_URL`과 `RP_INGEST_TOKEN`을 함께 설정하면 기존 1.2 서버의 rp-ingest.php로 완료 결과를 전송합니다. 이 값과 관계없이 수집 결과를 전용 MariaDB에 저장합니다. 토큰은 배포 파일에 넣지 않습니다. 이 작업은 고객 알림을 발송하지 않습니다.

## DSM의 완료 파일 접수

구형 DSM에서는 기존 `node:24-bookworm-slim` 이미지로 `node /app/runner/inbox.mjs`를 실행할 수 있습니다. 소스 폴더는 /app에 읽기 전용으로, 별도 데이터 폴더는 /data에 연결하고 RP_DATA=/data로 설정합니다. 공개 포트는 필요하지 않습니다.

데스크톱의 결과 저장 폴더를 NAS의 공유 폴더 `data/inbox`로 설정하거나 수집 결과를 그 아래 같은 구조로 동기화합니다. 프로그램은 매분 `inbox/{returns,goldbox,specials}/latest-complete.json`을 확인해 완료 시각이 더 최신인 결과만 `accepted/<상품군>.json`으로 원자적으로 교체합니다. 이 폴더는 비공개입니다. 접수와 상품 사이트 게시, 앱 푸시는 별개입니다.

같은 서비스에 쿠팡 파트너스 환경변수 `COUPANG_PARTNERS_ACCESS_KEY`와 `COUPANG_PARTNERS_SECRET_KEY`가 있으면 골드박스 공식 상품 API를 시간당 한 번 조회합니다. 키가 없으면 호출하지 않습니다. 정상 응답은 MariaDB에 저장하고 `data/partners/goldbox/latest.json`에도 최신 사본을 남깁니다. 공식 상품의 식별 단위와 웹에 표시된 옵션의 식별 단위가 다를 수 있어 가격 알림에 자동 합산하지 않습니다.
## 사이트 상품 목록 게시

`node runner/catalogue.mjs`는 MariaDB에서 상품군별 최근 완료본과 그 뒤의 부분 수집을 매분 읽어 `RP_CATALOGUE_FILE`을 한 번에 교체합니다. 전체 완료 시각은 `collectedAt`, 그 뒤 반영한 옵션은 `updatedOptionCount`와 `latestObservationAt`으로 구분합니다. 각 옵션에는 실제 관측 시각이 남습니다. 옵션을 식별할 수 없는 공식 API 기록은 별도로 보관합니다.

운영 PC의 Windows 예약 작업 `ReturnPick Export Sync`는 로그인 중 2분마다 현재 저장 폴더에서 회차별 `products.json`을 찾아 미전송분을 접수합니다. 전송 코드와 사용자 DPAPI로 암호화한 자격 정보는 사용자 LocalAppData의 ReturnPick 아래에 있습니다. `UploadState/last-check.json`에서 마지막 확인 시각·대기 수·오류를 확인할 수 있습니다. 이 작업은 상품 페이지를 열거나 수집기를 실행하지 않습니다.

Synology에서는 `returnpick-catalogue.synology.json`으로 별도 게시 컨테이너를 구성합니다. 웹 사이트에는 게시 폴더만 연결합니다. 운영 사이트의 `catalogue_file`을 새 파일로 지정하면 웹 목록·공유 상세·구매 이동·모바일 앱에서 같은 목록을 사용합니다. 기존 파일은 첫 배포 시 대조와 복구에 사용할 수 있습니다.
