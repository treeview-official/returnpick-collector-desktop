<?php
// 텔레그램 봇 웹훅: 휴대폰에서 봇에게 명령을 보내 집 PC 수집기를 움직입니다.
// 설정된 telegram_chat_id 의 메시지만 받습니다. setWebhook 때 secret_token 에 admin_token 의 sha256 앞 32자를 넣습니다.
//   /status            상태 보기
//   /run [소스]        지금 수집 (소스: all 기본, returns / goldbox / specials)
//   /stop              진행 중 수집 중지·저장
//   /retry             밀린 업로드 다시 보내기
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

$c = rp_config();
$secret = substr(hash('sha256', (string)$c['admin_token']), 0, 32);
if (!hash_equals($secret, (string)($_SERVER['HTTP_X_TELEGRAM_BOT_API_SECRET_TOKEN'] ?? ''))) rp_json(401, ['ok' => false]);
$update = rp_read_json_body();
$message = $update['message'] ?? null;
$chat = (string)($message['chat']['id'] ?? '');
$text = trim((string)($message['text'] ?? ''));
if ($chat === '' || $chat !== (string)$c['telegram_chat_id']) rp_json(200, ['ok' => true]); // 다른 사람의 메시지는 무시

$pdo = rp_db();
$parts = preg_split('/\s+/', $text);
$cmd = strtolower(preg_replace('/@.*$/', '', $parts[0] ?? ''));
$arg = strtolower($parts[1] ?? '');
$aliases = ['반품' => 'returns', '골드' => 'goldbox', '골드박스' => 'goldbox', '특가' => 'specials', '판매자특가' => 'specials', '전체' => 'all'];
$arg = $aliases[$arg] ?? $arg;
try {
    if ($cmd === '/status' || $cmd === '/start' || $cmd === '상태') $reply = rp_status_text(rp_status($pdo));
    elseif ($cmd === '/run' || $cmd === '수집') {
        $source = $arg === '' ? 'all' : $arg;
        rp_enqueue($pdo, 'run_now', $source);
        $reply = "▶️ 지금 수집($source) 명령을 넣었습니다. 집 PC가 1분 안에 가져갑니다.";
    } elseif ($cmd === '/stop' || $cmd === '중지') { rp_enqueue($pdo, 'stop', null); $reply = '⏹ 중지 명령을 넣었습니다.'; }
    elseif ($cmd === '/retry' || $cmd === '재전송') { rp_enqueue($pdo, 'flush_outbox', null); $reply = '🔁 밀린 업로드 재전송 명령을 넣었습니다.'; }
    else $reply = "명령: /status, /run [all|returns|goldbox|specials], /stop, /retry";
} catch (InvalidArgumentException $e) {
    $reply = '❌ ' . $e->getMessage();
}
rp_telegram($reply, $chat);
rp_json(200, ['ok' => true]);
