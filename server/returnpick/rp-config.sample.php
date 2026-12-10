<?php
// 이 파일을 config.php 로 복사한 뒤 값을 채웁니다. config.php 는 Git에 올리지 않습니다.
// 토큰은 길고 무작위인 값(예: 48자 이상)을 사용하세요.
return [
    // MySQL / MariaDB 접속 정보 (호스팅 관리 화면의 값)
    'db_dsn'  => 'mysql:host=localhost;dbname=YOUR_DB;charset=utf8mb4',
    'db_user' => 'YOUR_DB_USER',
    'db_pass' => 'YOUR_DB_PASSWORD',

    // 집 PC 수집기가 업로드·명령 확인에 쓰는 토큰. 수집기 앱 설정에 같은 값을 넣습니다.
    'ingest_token' => 'CHANGE_ME_LONG_RANDOM_INGEST_TOKEN',

    // 최신 전용 가격 점검 수신기를 설치한 서버에서만 true로 켭니다(기본은 로컬 점검만).
    'registered_price_checks' => false,

    // 관리자/클라우드가 "지금 수집" 같은 명령을 넣거나 상태를 볼 때 쓰는 토큰. ingest_token 과 다르게 둡니다.
    'admin_token' => 'CHANGE_ME_LONG_RANDOM_ADMIN_TOKEN',

    // 텔레그램 알림 (비워두면 알림 없이 DB 기록만 합니다)
    'telegram_bot_token' => '',
    'telegram_chat_id'   => '',

    // 쿠팡 파트너스 ID (표시 페이지 JSON의 partnerId 값)
    'partner_id' => '', // 운영 서버의 비공개 설정에만 자신의 ID를 입력합니다.

    // 경고 기준(분): 수집기 신호가 끊긴 시간, 소스별 마지막 업로드 이후 시간
    'heartbeat_stale_minutes' => 20,
    'ingest_stale_minutes'    => 180,

    // 업로드 1회 최대 크기(압축 해제 후, 바이트)
    'max_payload_bytes' => 40 * 1024 * 1024,
];
