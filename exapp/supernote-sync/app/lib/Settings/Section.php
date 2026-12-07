<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Settings;

use OCP\IL10N;
use OCP\Settings\IIconSection;

class Section implements IIconSection {
	public function __construct(
		private IL10N $l,
	) {
	}

	public function getID(): string {
		return 'supernote';
	}

	public function getName(): string {
		return $this->l->t('Supernote');
	}

	public function getPriority(): int {
		return 50;
	}

	public function getIcon(): string {
		return '';
	}
}
