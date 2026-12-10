# ReturnPick 서버 연동 (todaykeywords.kr/project/returnpick/)

집 PC 수집기 → `rp-ingest.php` → MySQL → `rp-cache/catalogue.json` → `rp-catalogue.php` → 기존 `index.php`/`app.js` 표시.
기존 파일(`index.php`, `app.js`, `catalogue.php`, `account.php` 등)은 덮어쓰지 않습니다. 새 파일은 모두 `rp-` 로 시작합니다.

## 파일

| 파일 | 역할 | 인증 |
|---|---|---|
| `schema.sql` | 테이블 6개 생성 (`rp_runs`, `rp_products`, `rp_commands`, `rp_heartbeat`, `rp_events`, `rp_alerts`) | — |
| `rp-config.sample.php` | 설정 예시 → `rp-config.php` 로 복사 | — |
| `rp-lib.php` | 공통 함수 (직접 호출 불가) | — |
| `rp-ingest.php` | 수집 결과 업로드 받기 → DB upsert → 표시용 JSON 갱신 | ingest_token |
| `rp-catalogue.php` | 표시 페이지가 읽는 JSON (기존 catalogue.php 와 같은 형태) | 공개 |
| `rp-agent.php` | 수집기 생존 신호·명령 받기·오류 보고 | ingest_token |
| `rp-admin.php` | 상태 조회, 집 PC에 명령 넣기 | admin_token |
| `rp-telegram.php` | 텔레그램 봇 명령 (/status /run /stop /retry) | 텔레그램 secret + chat_id |
| `rp-monitor.php` | 신호 끊김·업로드 지연 알림 (cron 10분) | CLI 또는 admin_token |

## 설치 순서

1. 파일 업로드: 이 폴더의 `rp-*.php`, `schema.sql` 을 서버 `project/returnpick/` 에 올립니다.
2. DB: 호스팅 관리 화면(phpMyAdmin 등)에서 `schema.sql` 실행.
3. 설정: `rp-config.sample.php` → `rp-config.php` 복사 후 DB 정보와 토큰 2개 입력.
   토큰 만들기 예: PowerShell `-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 48 | % {[char]$_})`
4. 보안: `.htaccess-rp` 내용을 `project/returnpick/.htaccess` 에 덧붙입니다(Apache). `rp-cache/` 폴더는 PHP가 쓸 수 있어야 합니다(첫 업로드 때 자동 생성).
5. 점검: `php -l rp-ingest.php` 등으로 문법 확인(서버에 SSH가 있으면). PHP 7.4 이상, pdo_mysql·mbstring·zlib 필요.
6. 수집기 앱: "서버 자동 저장"에 서버 주소 `https://todaykeywords.kr/project/returnpick/` 와 ingest_token 입력 → 저장 → 연결 확인.
7. 수집 1회 실행 → `rp-catalogue.php` 를 브라우저로 열어 상품이 보이는지 확인.
8. 표시 전환: `index.php` 의 `<meta name="returnpick-catalogue" content="catalogue.php">` 값을 `rp-catalogue.php` 로 바꿉니다.
   (또는 기존 `catalogue.php` 를 백업한 뒤 내용을 `<?php require __DIR__ . '/rp-catalogue.php';` 한 줄로 바꿉니다.)
9. 알림(선택):
   - 텔레그램 @BotFather 로 봇 생성 → 토큰을 `telegram_bot_token`, 내 chat id 를 `telegram_chat_id` 에 입력.
   - 웹훅 등록(한 번):
     `https://api.telegram.org/bot<봇토큰>/setWebhook?url=https://todaykeywords.kr/project/returnpick/rp-telegram.php&secret_token=<admin_token 의 sha256 앞 32자>`
     secret 값 계산: `php -r "echo substr(hash('sha256','<admin_token>'),0,32);"`
   - cron 10분마다: `php /경로/project/returnpick/rp-monitor.php`

## 제휴 링크

기존 `catalogue.php` 는 `affiliateUrl` 을 자체 딥링크 캐시로 채웠습니다(소스 미확인). 새 구조는 `rp_products.affiliate_url` 값이 있으면 그것을, 없으면 원본 링크를 씁니다.
기존 딥링크 캐시를 유지하려면 그 처리 코드에서 `rp_products.affiliate_url` 을 채우도록 연결하면 됩니다(업로드는 이 칸을 덮어쓰지 않습니다).

## 원격 요청 (클라우드 → 집 PC)

집 PC는 1분마다 `rp-agent.php?action=poll` 로 명령을 가져갑니다. 포트를 열 필요가 없습니다.

```bash
curl -X POST -H "Authorization: Bearer <admin_token>" -H "Content-Type: application/json" \
  -d '{"command":"run_now","source":"all"}' https://todaykeywords.kr/project/returnpick/rp-admin.php
curl -H "Authorization: Bearer <admin_token>" https://todaykeywords.kr/project/returnpick/rp-admin.php
```

명령: `run_now`(source: all / returns / goldbox / specials), `stop`, `flush_outbox`.

## 등록 링크 재점검 결과(1.4, 선택)

가격 점검은 토큰 없이 PC에 저장할 수 있습니다. 이 독립 PHP 서버에도 반영하려면 `rp-registered-prices.php`와 같은 버전의 `rp-agent.php`를 함께 설치한 다음, 비공개 `rp-config.php`에 `registered_price_checks => true`를 설정하세요. 기존 NAS 큐/일반 목록 수신기는 대상이 아닙니다. 앱은 인증된 서버가 별도 가격 점검 수신을 지원한다고 알릴 때만 그 전용 경로에 보냅니다.

등록된 활성 옵션의 상품·item·vendor 및 직전 관측 시각과 가격이 일치할 때만, 행 잠금과 트랜잭션 안에서 확인된 가격과 관측 시각을 갱신합니다. 새로운 행을 추가하지 않으며 카테고리, 재고, 제휴 링크, 정렬 순서와 전체 수집 회차를 바꾸지 않습니다. 그사이 목록 수집이 먼저 갱신한 행이나 이미 반영한 행은 건너뜁니다. 쿠폰 표시가만 확인된 결과는 항상 로컬 기록이며 서버 가격에 쓰지 않습니다.
