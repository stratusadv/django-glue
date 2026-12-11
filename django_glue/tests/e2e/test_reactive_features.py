from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
from playwright.sync_api import expect

if TYPE_CHECKING:
    from limelight.application import Application
    from playwright.sync_api import Page

pytestmark = [pytest.mark.e2e]


def _goto_reactive(page: Page, application: Application) -> None:
    page.goto(application.url('lab:reactive:page', {}))
    page.wait_for_function('window.Glue && window.Alpine')


def test_poll_directive_skips_unchanged_hash_and_renders_when_requested(
    page: Page,
    application: Application,
) -> None:
    poll_responses: list[dict] = []

    def capture_response(response) -> None:
        if '/__dg__/callable_attribute/' in response.url:
            try:
                poll_responses.append(response.json())
            except Exception:
                pass

    page.on('response', capture_response)
    _goto_reactive(page, application)

    status = page.get_by_test_id('reactive-status')
    expect(status.get_by_test_id('server-tick')).to_have_text('1')
    expect(status.get_by_test_id('proxy-loading')).to_have_text('idle')
    expect(page.get_by_test_id('global-loading')).to_have_text('idle')

    # Wait across multiple 120ms poll ticks; html_hash matches so DOM render hooks stay at 0.
    page.wait_for_timeout(450)
    assert len(poll_responses) >= 2
    assert all('html' not in entry['objects'][0] for entry in poll_responses)
    expect(status.get_by_test_id('render-hooks')).to_have_text('0')
    expect(status.get_by_test_id('render-events')).to_have_text('0')
    expect(status.get_by_test_id('proxy-loading')).to_have_text('idle')
    expect(page.get_by_test_id('global-loading')).to_have_text('idle')

    # skip_rerender=True without request_rerender omits HTML and leaves render hooks at 0.
    status.get_by_role('button', name='Quiet Nop').click()
    page.wait_for_timeout(100)
    expect(status.get_by_test_id('render-hooks')).to_have_text('0')

    # request_rerender() forces HTML update and fires both $onRender and glue:rendered once.
    status.get_by_role('button', name='Force Rerender').click()
    expect(status.get_by_test_id('server-tick')).to_have_text('2')
    expect(status.get_by_test_id('render-hooks')).to_have_text('1')
    expect(status.get_by_test_id('render-events')).to_have_text('1')


def test_proxy_and_client_loading_state_reflect_active_call(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    status = page.get_by_test_id('reactive-status')

    # Stop background polling noise for deterministic loading assertions.
    page.evaluate(
        """() => {
            const el = document.querySelector('[data-testid=reactive-status]');
            const proxy = Glue.from(el);
            proxy._pollers.forEach(stop => stop());
        }"""
    )

    page.evaluate(
        """() => {
            window.__loadingTransitions = [];
            const proxy = Glue.from(document.querySelector('[data-testid=reactive-status]'));
            Alpine.effect(() => {
                window.__loadingTransitions.push({
                    proxy: proxy.$loading,
                    slow: proxy.$calling.slow_action,
                    global: Glue.$loading,
                });
            });
            window.__slowPromise = proxy.slow_action();
        }"""
    )

    expect(status.get_by_test_id('slow-runs')).to_have_text('1')
    expect(status.get_by_test_id('proxy-loading')).to_have_text('idle')
    expect(status.get_by_test_id('calling-slow')).to_have_text('idle')
    expect(page.get_by_test_id('global-loading')).to_have_text('idle')

    transitions = page.evaluate('window.__loadingTransitions')
    assert {'proxy': True, 'slow': True, 'global': True} in transitions
    assert transitions[-1] == {'proxy': False, 'slow': False, 'global': False}


def test_page_scoped_listener_updates_sibling_in_single_post(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    attribute_posts: list[list[dict]] = []

    def on_request(request) -> None:
        if '/__dg__/callable_attribute/' in request.url and request.method == 'POST':
            raw = request.post_data or ''
            if 'bump_status' in raw:
                attribute_posts.append([request.url])

    page.on('request', on_request)

    status = page.get_by_test_id('reactive-status')
    sibling = page.get_by_test_id('reactive-sibling')

    status.get_by_role('button', name='Bump Status').click()
    expect(status.get_by_test_id('status-text')).to_have_text('bumped')
    expect(sibling.get_by_test_id('sibling-heard-count')).to_have_text('1')
    expect(sibling.get_by_test_id('sibling-last-label')).to_have_text('bumped')
    assert len(attribute_posts) == 1


def test_callable_uploads_file_argument_over_multipart(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    status = page.get_by_test_id('reactive-status')

    status.get_by_test_id('upload-input').set_input_files(
        {
            'name': 'notes.txt',
            'mimeType': 'text/plain',
            'buffer': b'hello-from-playwright',
        }
    )

    expect(status.get_by_test_id('upload-result')).to_contain_text('"notes.txt"')
    payload = json.loads(status.get_by_test_id('upload-result').inner_text())
    assert payload == {
        'name': 'notes.txt',
        'size': 21,
        'content': 'hello-from-playwright',
    }


def test_downloads_inline_url_and_http_helper_succeed(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    status = page.get_by_test_id('reactive-status')

    with page.expect_download() as inline_dl:
        status.get_by_role('button', name='Download Inline').click()
    assert inline_dl.value.suggested_filename == 'inline-export.csv'
    assert inline_dl.value.path().read_text(encoding='utf-8') == 'id,val\n1,ok\n'

    with page.expect_download() as effect_dl:
        status.get_by_role('button', name='Download Url').click()
    assert effect_dl.value.suggested_filename == 'endpoint-export.txt'
    assert effect_dl.value.path().read_text(encoding='utf-8') == 'endpoint-binary-payload'

    download_url = application.url('lab:reactive:download_file', {})
    with page.expect_download() as direct_dl:
        page.evaluate('(url) => Glue.http.download(url)', download_url)
    assert direct_dl.value.suggested_filename == 'served-file.txt'
    assert direct_dl.value.path().read_text(encoding='utf-8') == 'endpoint-binary-payload'


def test_replace_child_updates_alpine_and_disposes_previous_child(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    host = page.get_by_test_id('reactive-child-host')

    expect(host.get_by_test_id('child-name-input')).to_have_value('Child v1 #0')
    expect(host.get_by_test_id('child-name-text')).to_have_text('Child v1 #0')

    initial_address = page.evaluate(
        "() => Glue.from(document.querySelector('[data-testid=reactive-child-host]')).child_form._record.address"
    )

    host.get_by_role('button', name='Swap Child').click()

    expect(host.get_by_test_id('child-swaps')).to_have_text('1')
    expect(host.get_by_test_id('child-name-input')).to_have_value('Child v2 #1')
    expect(host.get_by_test_id('child-name-text')).to_have_text('Child v2 #1')

    check = page.evaluate(
        """(oldAddress) => {
            const hostProxy = Glue.from(document.querySelector('[data-testid=reactive-child-host]'));
            return {
                newAddress: hostProxy.child_form._record.address,
                oldPresent: Boolean(Glue._registry.getRecord(oldAddress)),
            };
        }""",
        initial_address,
    )
    assert check['newAddress'] != initial_address
    assert check['oldPresent'] is False


def test_keyed_child_updates_alpine_and_disposes_previous_child_without_replace_child(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    host = page.get_by_test_id('reactive-child-host')

    expect(host.get_by_test_id('keyed-platform')).to_have_text('slack')
    expect(host.get_by_test_id('keyed-name-input')).to_have_value('Keyed slack')
    expect(host.get_by_test_id('keyed-name-text')).to_have_text('Keyed slack')

    initial_address = page.evaluate(
        "() => Glue.from(document.querySelector('[data-testid=reactive-child-host]')).keyed_form._record.address"
    )

    host.get_by_role('button', name='Switch Platform').click()

    expect(host.get_by_test_id('keyed-platform')).to_have_text('github')
    expect(host.get_by_test_id('keyed-name-input')).to_have_value('Keyed github')
    expect(host.get_by_test_id('keyed-name-text')).to_have_text('Keyed github')

    check = page.evaluate(
        """(oldAddress) => {
            const hostProxy = Glue.from(document.querySelector('[data-testid=reactive-child-host]'));
            return {
                newAddress: hostProxy.keyed_form._record.address,
                oldPresent: Boolean(Glue._registry.getRecord(oldAddress)),
            };
        }""",
        initial_address,
    )
    assert check['newAddress'] != initial_address
    assert check['oldPresent'] is False


@pytest.mark.console_error_expected('401')
def test_http_on_error_retries_after_unauthorized_response(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    auth_url = application.url('lab:reactive:auth_protected', {})

    result = page.evaluate(
        """async (url) => {
            let token = 'stale-token';
            const stopBefore = Glue.config.http.beforeRequest(req => {
                req.headers['X-Auth-Token'] = token;
            });
            const stopError = Glue.config.http.onRequestError(async ({error, attempt, retry}) => {
                if (error instanceof Glue.errors.GlueHttpError && error.status === 401 && attempt === 0) {
                    token = 'fresh-token';
                    return await retry();
                }
            });
            try {
                return await Glue.fetch(url);
            } finally {
                stopBefore();
                stopError();
            }
        }""",
        auth_url,
    )

    assert result == {'ok': True, 'source': 'retried'}


@pytest.mark.console_error_expected('ERR_INTERNET_DISCONNECTED')
def test_http_reachability_tracks_offline_and_recovers_on_ping(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    http_status = page.get_by_test_id('http-status')
    global_offline = page.get_by_test_id('global-offline')
    expect(http_status).to_have_text('online')
    expect(global_offline).to_have_text('online')

    try:
        page.context.set_offline(True)
        err_result = page.evaluate(
            """async () => {
                const proxy = Glue.from(document.querySelector('[data-testid=reactive-status]'));
                try {
                    await proxy.quiet_nop();
                    return {threw: false};
                } catch (err) {
                    return {
                        threw: true,
                        isTransport: Glue.errors.isGlueTransportError(err),
                        status: Glue.http.status,
                        online: Glue.http.online,
                        offline: Glue.http.offline,
                        globalOnline: Glue.$online,
                        globalOffline: Glue.$offline,
                    };
                }
            }"""
        )
        assert err_result['threw'] is True
        assert err_result['isTransport'] is True
        assert err_result['status'] == 'offline'
        assert err_result['online'] is False
        assert err_result['offline'] is True
        assert err_result['globalOnline'] is False
        assert err_result['globalOffline'] is True
        expect(http_status).to_have_text('offline')
        expect(global_offline).to_have_text('offline')

        page.context.set_offline(False)
        pinged = page.evaluate('() => Glue.http.ping()')
        assert pinged is True
        expect(http_status).to_have_text('online')
        expect(global_offline).to_have_text('online')
    finally:
        page.context.set_offline(False)


def test_django_messages_drain_to_multiple_subscribers(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    status = page.get_by_test_id('reactive-status')

    page.evaluate(
        """() => {
            window.__msgsA = [];
            window.__msgsB = [];
            Glue.onMessage(({messages}) => window.__msgsA.push(...messages));
            Glue.onMessage(({messages}) => window.__msgsB.push(...messages));
        }"""
    )

    status.get_by_role('button', name='Trigger Messages').click()
    page.wait_for_function('() => window.__msgsA.length >= 2 && window.__msgsB.length >= 2')

    msgs_a = page.evaluate('window.__msgsA')
    msgs_b = page.evaluate('window.__msgsB')
    assert [m['message'] for m in msgs_a] == ['From Glue shortcut', 'From Django messages']
    assert [m['level_tag'] for m in msgs_a] == ['info', 'success']
    assert msgs_b == msgs_a


def test_refresh_all_batches_multiple_proxies_into_one_post(
    page: Page,
    application: Application,
) -> None:
    _goto_reactive(page, application)
    posts: list[list[str]] = []

    def capture_request(request) -> None:
        if '/__dg__/callable_attribute/' in request.url and request.method == 'POST':
            raw = request.post_data or ''
            if 'Batch Form' in raw or 'reactive_form_a' in raw:
                posts.append([request.url])

    page.on('request', capture_request)

    result = page.evaluate(
        """async () => {
            const refreshed = await Glue.refreshAll([Glue.form.reactive_form_a, Glue.form.reactive_form_b], {silent: true});
            return {
                count: refreshed.length,
                names: refreshed.map(f => f.name),
                loading: Glue.$loading,
            };
        }"""
    )

    assert result == {'count': 2, 'names': ['Batch Form A', 'Batch Form B'], 'loading': False}
    assert len(posts) == 1

