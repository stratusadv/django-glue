from __future__ import annotations

from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import render

from django_glue import Glue
from test_project.gorilla.forms import GorillaNameForm
from test_project.lab.components import REACTIVE_LAB_STATE


def reactive_page_view(request: HttpRequest) -> HttpResponse:
    REACTIVE_LAB_STATE['tick'] = 1
    Glue.form(request=request, target=GorillaNameForm(initial={'name': 'Batch Form A'}), unique_name='reactive_form_a')
    Glue.form(request=request, target=GorillaNameForm(initial={'name': 'Batch Form B'}), unique_name='reactive_form_b')
    return render(request, 'lab/reactive/page.html', {'page_title': 'Reactive Features E2E Lab'})


def reactive_download_view(request: HttpRequest) -> HttpResponse:
    del request
    response = HttpResponse(b'endpoint-binary-payload', content_type='text/plain')
    response['Content-Disposition'] = 'attachment; filename="served-file.txt"'
    return response


def reactive_auth_protected_view(request: HttpRequest) -> JsonResponse:
    if request.headers.get('X-Auth-Token') == 'fresh-token':
        return JsonResponse({'ok': True, 'source': 'retried'})
    return JsonResponse({'error': 'unauthorized'}, status=401)

