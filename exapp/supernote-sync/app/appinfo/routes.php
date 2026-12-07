<?php
declare(strict_types=1);

/**
 * Routes (app id: supernote_sync):
 *   GET  /apps/supernote_sync/settings   -> SettingsController::load
 *   POST /apps/supernote_sync/settings   -> SettingsController::save
 */
return [
	'routes' => [
		['name' => 'settings#load', 'url' => '/settings', 'verb' => 'GET'],
		['name' => 'settings#save', 'url' => '/settings', 'verb' => 'POST'],
		['name' => 'viewer#resolve', 'url' => '/viewpath', 'verb' => 'GET'],
		['name' => 'viewer#file', 'url' => '/viewer/file/{fileId}', 'verb' => 'GET'],
		['name' => 'viewer#sibling', 'url' => '/viewer/sibling/{fileId}/{suffix}', 'verb' => 'GET'],
		['name' => 'viewer_page#show', 'url' => '/viewer/{fileId}', 'verb' => 'GET'],
	],
	'ocs' => [
		['name' => 'personal#status', 'url' => '/api/v1/personal', 'verb' => 'GET'],
		['name' => 'personal#link', 'url' => '/api/v1/personal', 'verb' => 'POST'],
		['name' => 'personal#unlink', 'url' => '/api/v1/personal/unlink', 'verb' => 'POST'],
	],
];
