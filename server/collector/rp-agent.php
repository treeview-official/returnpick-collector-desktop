<?php
require __DIR__.'/common.php';
authorize('upload');
queue_ready();
reply(200,array('ok'=>true,'commands'=>array(),'mode'=>'nas-upload','capabilities'=>price_worker_ready()?array('registered_price_check_v1'):array()));
