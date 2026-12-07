<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Settings;

use OCP\AppFramework\Http\TemplateResponse;
use OCP\Settings\ISettings;
use OCP\Util;

class Personal implements ISettings {
	public function getSection(): string {
		return 'supernote';
	}

	public function getPriority(): int {
		return 10;
	}

	public function getForm(): TemplateResponse {
		Util::addScript('supernote_sync', 'personal');
		return new TemplateResponse('supernote_sync', 'personal');
	}
}
