from django.urls import path

from test_project.lab.views import reactive_views

app_name = 'reactive'

urlpatterns = [
    path('', reactive_views.reactive_page_view, name='page'),
    path('download/', reactive_views.reactive_download_view, name='download_file'),
    path('auth-protected/', reactive_views.reactive_auth_protected_view, name='auth_protected'),
]

