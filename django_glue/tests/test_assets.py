import hashlib
import re

from pathlib import Path

from django.contrib.staticfiles import finders
from django.template import RequestContext, Template
from django.test import RequestFactory, TestCase, override_settings

from django_glue import constants
from django_glue.assets import BUNDLE_STATIC_PATH, BUNDLE_STATIC_PATH_MINIFIED, asset_version


class AssetVersionTestCase(TestCase):
    def _init_tag_html(self) -> str:
        request = RequestFactory().get('/')
        request.session = self.client.session
        template = Template('{% load django_glue %}{% django_glue_init %}')

        return template.render(RequestContext(request, {}))

    def test_asset_version_hashes_the_bundle_that_is_served(self):
        bundles = {False: BUNDLE_STATIC_PATH_MINIFIED, True: BUNDLE_STATIC_PATH}
        versions = {}

        for debug, bundle in bundles.items():
            content = Path(finders.find(bundle)).read_bytes()
            digest = hashlib.sha1(content, usedforsecurity=False).hexdigest()[:8]

            with self.subTest(debug=debug), override_settings(DEBUG=debug):
                versions[debug] = asset_version()

                self.assertEqual(versions[debug], f'{constants.__VERSION__}.{digest}')

        self.assertNotEqual(versions[False], versions[True])

    def test_asset_version_is_package_version_plus_bundle_hash(self):
        version = asset_version()

        self.assertRegex(version, rf'^{re.escape(constants.__VERSION__)}\.[0-9a-f]{{8}}$')
        self.assertEqual(asset_version(), version)

    @override_settings(DEBUG=True)
    def test_init_tag_loads_the_unminified_bundle_when_debug_is_on(self):
        html = self._init_tag_html()

        self.assertIn(f'/django_glue.js?v={asset_version()}"', html)
        self.assertNotIn('django_glue.min.js', html)

    def test_init_tag_versions_the_bundle_url_by_content(self):
        html = self._init_tag_html()

        self.assertIn(f'/django_glue.min.js?v={asset_version()}"', html)
