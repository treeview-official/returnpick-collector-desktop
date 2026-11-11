<?php
// 표시 페이지(index.php / app.js)가 읽는 카탈로그 JSON. 기존 catalogue.php 와 같은 형태입니다.
// 업로드 때마다 rp-cache/catalogue.json 을 새로 만들고, 여기서는 그 파일을 그대로 내보냅니다.
// 적용: index.php 의 <meta name="returnpick-catalogue" content="..."> 값을 rp-catalogue.php 로 바꿉니다.
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

$file = rp_cache_file();
if (!is_file($file)) {
    try { rp_write_cache(rp_db()); }
    catch (Throwable $e) { error_log('rp-catalogue: ' . $e->getMessage()); rp_json(503, ['ok' => false, 'error' => 'data unavailable', 'products' => []]); }
}
$mtime = (int)filemtime($file);
$etag = '"' . $mtime . '-' . filesize($file) . '"';
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-cache');
header('ETag: ' . $etag);
header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $mtime) . ' GMT');
if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) { http_response_code(304); exit; }
readfile($file);
