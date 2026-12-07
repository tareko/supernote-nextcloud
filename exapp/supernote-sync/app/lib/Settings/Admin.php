<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Settings;

use OCP\AppFramework\Http\TemplateResponse;
use OCP\AppFramework\Services\IInitialState;
use OCP\IAppConfig;
use OCP\Settings\ISettings;
use OCP\Util;

class Admin implements ISettings {
	public function __construct(
		private IAppConfig $appConfig,
		private IInitialState $initialState,
	) {
	}

	public function getSection(): string {
		return 'supernote';
	}

	public function getPriority(): int {
		return 50;
	}

	public function getForm(): TemplateResponse {
		Util::addScript('supernote_sync', 'admin');

		// The device-facing gateway is a dedicated vhost (routing /api and
		// /socket.io to the service), NOT this Nextcloud host.
		$gateway = $this->appConfig->getValueString('supernote_sync', 'gateway_url', 'https://sn.example.org');
		$this->initialState->provideInitialState('gateway_url', $gateway);

		return new TemplateResponse('supernote_sync', 'admin');
	}
}
