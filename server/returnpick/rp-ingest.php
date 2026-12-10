<?php
// 집 PC 수집기 → 서버 DB 저장.
// POST, Authorization: Bearer <ingest_token>, Content-Encoding: gzip (선택)
// 본문: { "agent": "home-pc", "source": "returns|goldbox|specials", "data": <수집기 latest.json 형태> }
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') rp_json(405, ['ok' => false, 'error' => 'POST only']);
rp_require_token('ingest');
@set_time_limit(120);

$body = rp_read_json_body();
$source = $body['source'] ?? '';
$data = $body['data'] ?? null;
$agent = rp_str($body['agent'] ?? null, 64);
if (!in_array($source, RP_SOURCES, true)) rp_json(400, ['ok' => false, 'error' => 'source 값이 올바르지 않습니다.']);
if (!is_array($data) || !is_array($data['products'] ?? null)) rp_json(400, ['ok' => false, 'error' => 'data.products 가 없습니다.']);
if (isset($data['checkKind'])) rp_json(422, ['ok' => false, 'error' => 'Use the dedicated price-check endpoint.']);
$runId = (string)($data['runId'] ?? '');
if (!preg_match('/^[\w-]{1,100}$/', $runId)) rp_json(400, ['ok' => false, 'error' => 'runId 가 올바르지 않습니다.']);

$pdo = rp_db();
$now = rp_now();
$startedAt = rp_dt($data['startedAt'] ?? null) ?? $now;
$finishedAt = rp_dt($data['finishedAt'] ?? null);
$complete = !empty($data['collectionComplete']) ? 1 : 0;
$meta = $data;
unset($meta['products']);

// 이 회차보다 늦게 시작한 회차가 이미 있으면(밀린 업로드) 상품 상태를 덮어쓰지 않습니다.
$newer = $pdo->prepare('SELECT COUNT(*) FROM rp_runs WHERE source = ? AND run_id <> ? AND started_at > ?');
$newer->execute([$source, $runId, $startedAt]);
$isLatest = (int)$newer->fetchColumn() === 0;

$columns = ['product_id', 'item_id', 'vendor_item_id', 'title', 'image_url', 'original_url', 'listed_price', 'listed_original_price',
    'listed_discount_percent', 'used_lowest_price', 'displayed_offer_count', 'sold_out', 'sort_order', 'active', 'last_run_id', 'data', 'updated_at'];
$newerRow = '(last_observed_at IS NULL OR VALUES(last_observed_at) >= last_observed_at)';
$updates = [];
foreach ($columns as $col) $updates[] = "$col = IF($newerRow, VALUES($col), $col)";
$updates[] = 'first_observed_at = LEAST(COALESCE(first_observed_at, VALUES(first_observed_at)), VALUES(first_observed_at))';
$updates[] = "last_observed_at = IF($newerRow, VALUES(last_observed_at), last_observed_at)"; // 반드시 마지막
$all = array_merge(['source', 'product_key'], $columns, ['first_observed_at', 'last_observed_at']);
$upsert = $pdo->prepare('INSERT INTO rp_products (' . implode(',', $all) . ') VALUES (' . rtrim(str_repeat('?,', count($all)), ',') . ') ON DUPLICATE KEY UPDATE ' . implode(', ', $updates));

$pdo->beginTransaction();
try {
    $pdo->prepare('INSERT INTO rp_runs (run_id, source, status, complete, product_count, started_at, finished_at, received_at, agent, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE status = VALUES(status), complete = VALUES(complete), product_count = VALUES(product_count),
          finished_at = VALUES(finished_at), received_at = VALUES(received_at), agent = VALUES(agent), meta = VALUES(meta)')
        ->execute([$runId, $source, rp_str($data['status'] ?? null, 32) ?? 'unknown', $complete, count($data['products']), $startedAt, $finishedAt, $now, $agent,
            json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE)]);

    $saved = 0;
    foreach (array_values($data['products']) as $index => $p) {
        if (!is_array($p) || !isset($p['title'])) continue;
        $key = rp_product_key($p);
        if ($key === '::' || strlen($key) > 120) continue;
        $observed = rp_dt($p['observedAt'] ?? null) ?? $startedAt;
        $first = rp_dt($p['firstObservedAt'] ?? null) ?? $observed;
        $upsert->execute([
            $source, $key,
            rp_str((string)($p['productId'] ?? ''), 24), rp_str((string)($p['itemId'] ?? ''), 24), rp_str((string)($p['vendorItemId'] ?? ''), 24),
            rp_str($p['title'], 500) ?? '', rp_str($p['imageUrl'] ?? null, 1000), rp_str($p['originalUrl'] ?? null, 1000),
            rp_int($p['listedPrice'] ?? null), rp_int($p['listedOriginalPrice'] ?? null), rp_int($p['listedDiscountPercent'] ?? null),
            rp_int($p['usedLowestPrice'] ?? null), rp_int($p['displayedOfferCount'] ?? null),
            isset($p['soldOut']) && is_bool($p['soldOut']) ? (int)$p['soldOut'] : null,
            $index, 1, $runId, json_encode($p, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE), $now,
            $first, $observed,
        ]);
        $saved++;
    }

    // 최신 회차가 정상 완료이면, 이번에 보이지 않은 상품은 목록에서 내립니다(삭제하지 않음).
    $deactivated = 0;
    if ($isLatest && $complete && $saved > 0) {
        $off = $pdo->prepare('UPDATE rp_products SET active = 0, updated_at = ? WHERE source = ? AND active = 1 AND (last_run_id IS NULL OR last_run_id <> ?)');
        $off->execute([$now, $source, $runId]);
        $deactivated = $off->rowCount();
    }
    $pdo->commit();
} catch (Throwable $e) {
    $pdo->rollBack();
    error_log('rp-ingest: ' . $e->getMessage());
    rp_json(500, ['ok' => false, 'error' => 'DB 저장 실패']);
}

$cacheBytes = rp_write_cache($pdo);
rp_resolve('ingest_stale_' . $source, '✅ ' . RP_SOURCE_LABELS[$source] . ' 업로드가 다시 들어왔습니다.');
rp_json(200, ['ok' => true, 'runId' => $runId, 'source' => $source, 'saved' => $saved, 'deactivated' => $deactivated, 'latest' => $isLatest, 'cacheBytes' => $cacheBytes]);
