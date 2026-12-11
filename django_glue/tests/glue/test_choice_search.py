from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.db.models import F
from django.test import RequestFactory

from django_glue import Glue
from django_glue.glue.options.django.choices import GlueRelatedModelChoices
from test_project.fight.models import Fight
from test_project.gorilla.models import Gorilla

if TYPE_CHECKING:
    from django.db.models import QuerySet

pytestmark = pytest.mark.django_db


def _load_labels(queryset: QuerySet, search: str = '') -> list[str]:
    request = RequestFactory().get('/page/')
    result = GlueRelatedModelChoices(queryset).load(search=search, request=request)
    return [item['label'] for item in result['results']]


def test_multi_word_search_matches_across_multiple_fields_and_ranks_by_relevance() -> None:
    Gorilla.objects.create(name='Alpha Logistics', description='Portal Rewrite')
    Gorilla.objects.create(name='Acme Corp', description='Billing App')
    Gorilla.objects.create(name='Beta Corp', description='Acme Portal')
    Gorilla.objects.create(name='Acme Corp', description='Portal Rewrite')
    Gorilla.objects.create(name='Unrelated', description='Something Else')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name', 'description'),
        search_fields=('name', 'description'),
        fields=('description',),
    )

    request = RequestFactory().get('/page/')
    result = GlueRelatedModelChoices(queryset).load(search='acme portal', request=request)
    pairs = [(item['label'], item['obj']['description']) for item in result['results']]

    assert pairs == [
        ('Acme Corp', 'Portal Rewrite'),
        ('Beta Corp', 'Acme Portal'),
        ('Acme Corp', 'Billing App'),
        ('Alpha Logistics', 'Portal Rewrite'),
    ]


def test_multi_word_search_is_order_independent_and_case_insensitive() -> None:
    Gorilla.objects.create(name='Acme Corp', description='Portal Rewrite')
    Gorilla.objects.create(name='Other', description='Portal')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name'),
        search_fields=('name', 'description'),
    )

    assert _load_labels(queryset, search='PORTAL acme') == ['Acme Corp', 'Other']


def test_multi_word_search_on_single_field_ranks_more_word_hits_first() -> None:
    Gorilla.objects.create(name='Alpha Portal')
    Gorilla.objects.create(name='Zebra Portal Build')
    Gorilla.objects.create(name='Build Notes')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name'),
        search_fields=('name',),
    )

    assert _load_labels(queryset, search='portal build') == [
        'Zebra Portal Build',
        'Alpha Portal',
        'Build Notes',
    ]


def test_single_word_search_across_multiple_fields_prefers_both_then_field_order() -> None:
    Gorilla.objects.create(name='Alpha', description='Kong fighter')
    Gorilla.objects.create(name='Kong', description='Heavyweight')
    Gorilla.objects.create(name='Kong', description='King Kong')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name', 'description'),
        search_fields=('name', 'description'),
        fields=('description',),
    )

    request = RequestFactory().get('/page/')
    result = GlueRelatedModelChoices(queryset).load(search='kong', request=request)
    pairs = [(item['label'], item['obj']['description']) for item in result['results']]

    assert pairs == [
        ('Kong', 'King Kong'),
        ('Kong', 'Heavyweight'),
        ('Alpha', 'Kong fighter'),
    ]


def test_duplicate_words_do_not_double_count_hits() -> None:
    Gorilla.objects.create(name='Acme Corp', description='Acme Portal Build')
    Gorilla.objects.create(name='Acme Corp', description='Portal Rewrite')

    queryset = Glue.choices(
        Gorilla.objects.order_by('description'),
        search_fields=('name', 'description'),
        fields=('description',),
    )

    request = RequestFactory().get('/page/')
    result = GlueRelatedModelChoices(queryset).load(search='acme ACME portal', request=request)
    descriptions = [item['obj']['description'] for item in result['results']]

    assert descriptions == ['Acme Portal Build', 'Portal Rewrite']


def test_relevance_ranking_works_with_annotated_relation_fields_and_search_limit() -> None:
    acme = Gorilla.objects.create(name='Acme Corp')
    alpha = Gorilla.objects.create(name='Alpha Co')
    beta = Gorilla.objects.create(name='Beta Co')

    Fight.objects.create(name='Portal A', description='', red_corner=alpha, blue_corner=alpha)
    Fight.objects.create(name='Portal B', description='', red_corner=beta, blue_corner=beta)
    Fight.objects.create(name='Portal Rewrite', description='', red_corner=acme, blue_corner=acme)

    queryset = Glue.choices(
        Fight.objects.annotate(corner_name=F('red_corner__name')).order_by('corner_name', 'name'),
        search_fields=('corner_name', 'name'),
        search_limit=2,
    )

    assert _load_labels(queryset, search='acme portal') == ['Portal Rewrite', 'Portal A']


def test_whitespace_only_search_behaves_like_empty_search() -> None:
    Gorilla.objects.create(name='Beta')
    Gorilla.objects.create(name='Alpha')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name'),
        search_fields=('name',),
    )

    assert _load_labels(queryset, search='   ') == ['Alpha', 'Beta']


def test_relevance_ranking_works_on_distinct_querysets() -> None:
    Gorilla.objects.create(name='Alpha', description='Portal')
    Gorilla.objects.create(name='Acme', description='Portal')

    queryset = Glue.choices(
        Gorilla.objects.distinct().order_by('name'),
        search_fields=('name', 'description'),
    )

    assert _load_labels(queryset, search='acme portal') == ['Acme', 'Alpha']


def test_primary_field_full_match_outranks_split_field_match() -> None:
    Gorilla.objects.create(name='Acme Corp', description='Portal Rewrite')
    Gorilla.objects.create(name='Acme Portal', description='Other')
    Gorilla.objects.create(name='Acme Portal', description='Acme Portal')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name', 'description'),
        search_fields=('name', 'description'),
        fields=('description',),
    )

    request = RequestFactory().get('/page/')
    result = GlueRelatedModelChoices(queryset).load(search='acme portal', request=request)
    pairs = [(item['label'], item['obj']['description']) for item in result['results']]

    assert pairs == [
        ('Acme Portal', 'Acme Portal'),
        ('Acme Portal', 'Other'),
        ('Acme Corp', 'Portal Rewrite'),
    ]


def test_search_words_preserves_non_ascii_casing_and_enforces_limits() -> None:
    from django_glue.glue.options.django.choices import _search_words  # noqa: PLC0415
    from django_glue.glue.options.django.constants import MAX_SEARCH_LENGTH, MAX_SEARCH_WORDS  # noqa: PLC0415

    assert _search_words('Straße Übung übung İzmir') == ['Straße', 'Übung', 'İzmir']
    assert len(_search_words(' '.join(f'word{index}' for index in range(MAX_SEARCH_WORDS + 5)))) == MAX_SEARCH_WORDS

    long_query = 'a' * (MAX_SEARCH_LENGTH - 2) + ' bcdef'
    assert _search_words(long_query) == ['a' * (MAX_SEARCH_LENGTH - 2), 'b']

    Gorilla.objects.create(name='Übung Straße')
    Gorilla.objects.create(name='Other')
    queryset = Glue.choices(Gorilla.objects.order_by('name'), search_fields=('name',))

    assert _load_labels(queryset, search='Übung') == ['Übung Straße']
    assert _load_labels(queryset, search='Straße') == ['Übung Straße']


def test_searchable_choices_rejects_distinct_on_fields() -> None:
    with pytest.raises(ValueError, match=r'distinct\(\*fields\)'):
        Glue.choices(
            Gorilla.objects.distinct('name'),
            search_fields=('name',),
        )


def test_searchable_choices_paginate_partial_and_exact_multiple_pages() -> None:
    request = RequestFactory().get('/page/')

    for index in range(5):
        Gorilla.objects.create(name=f'Gorilla {index}')

    partial_queryset = Glue.choices(
        Gorilla.objects.order_by('pk'),
        search_fields=('name',),
        search_limit=2,
    )
    choices_helper = GlueRelatedModelChoices(partial_queryset)

    page1 = choices_helper.load(request=request, offset=0)
    page2 = choices_helper.load(request=request, offset=2)
    page3 = choices_helper.load(request=request, offset=4)

    assert [item['label'] for item in page1['results']] == ['Gorilla 0', 'Gorilla 1']
    assert page1['has_more'] is True
    assert [item['label'] for item in page2['results']] == ['Gorilla 2', 'Gorilla 3']
    assert page2['has_more'] is True
    assert [item['label'] for item in page3['results']] == ['Gorilla 4']
    assert page3['has_more'] is False

    # Add one more item so total (6) is an exact multiple of search_limit (2)
    Gorilla.objects.create(name='Gorilla 5')
    exact_page3 = choices_helper.load(request=request, offset=4)
    assert [item['label'] for item in exact_page3['results']] == ['Gorilla 4', 'Gorilla 5']
    assert exact_page3['has_more'] is False


def test_searchable_pagination_breaks_ordering_ties_deterministically_by_pk() -> None:
    request = RequestFactory().get('/page/')
    created = [Gorilla.objects.create(name='SameName') for _ in range(5)]

    queryset = Glue.choices(
        Gorilla.objects.order_by('name'),
        search_fields=('name',),
        search_limit=2,
    )
    choices_helper = GlueRelatedModelChoices(queryset)

    seen_pks = []
    offset = 0
    while True:
        page = choices_helper.load(search='samename', offset=offset, request=request)
        seen_pks.extend(item['value'] for item in page['results'])
        if not page['has_more']:
            break
        offset += len(page['results'])

    assert seen_pks == [gorilla.pk for gorilla in created]


def test_searchable_choices_paginate_multi_word_relevance_results() -> None:
    request = RequestFactory().get('/page/')
    Gorilla.objects.create(name='Acme Portal', description='Top')
    Gorilla.objects.create(name='Acme Alpha', description='Portal')
    Gorilla.objects.create(name='Beta', description='Acme Portal')
    Gorilla.objects.create(name='Portal Only', description='Else')
    Gorilla.objects.create(name='Unrelated', description='None')

    queryset = Glue.choices(
        Gorilla.objects.order_by('name'),
        search_fields=('name', 'description'),
        search_limit=2,
    )
    choices_helper = GlueRelatedModelChoices(queryset)

    page1 = choices_helper.load(search='acme portal', offset=0, request=request)
    page2 = choices_helper.load(search='acme portal', offset=2, request=request)

    assert len(page1['results']) == 2
    assert page1['has_more'] is True
    assert len(page2['results']) == 2
    assert page2['has_more'] is False
    assert page1['results'][0]['label'] == 'Acme Portal'


def test_searchable_choices_enforce_max_choice_offset(monkeypatch: pytest.MonkeyPatch) -> None:
    import django_glue.glue.options.django.choices as choices_module  # noqa: PLC0415

    monkeypatch.setattr(choices_module, 'MAX_CHOICE_OFFSET', 4)
    request = RequestFactory().get('/page/')
    for index in range(6):
        Gorilla.objects.create(name=f'Gorilla {index}')

    queryset = Glue.choices(
        Gorilla.objects.order_by('pk'),
        search_fields=('name',),
        search_limit=2,
    )
    choices_helper = GlueRelatedModelChoices(queryset)

    page1 = choices_helper.load(offset=0, request=request)
    assert len(page1['results']) == 2
    assert page1['has_more'] is True

    page2 = choices_helper.load(offset=2, request=request)
    assert len(page2['results']) == 2
    assert page2['has_more'] is False

    beyond_cap = choices_helper.load(offset=4, request=request)
    assert beyond_cap == {'results': [], 'has_more': False}


def test_load_rejects_negative_and_boolean_offset_and_handles_unsearchable_offset() -> None:
    request = RequestFactory().get('/page/')
    Gorilla.objects.create(name='One')
    Gorilla.objects.create(name='Two')

    unsearchable = GlueRelatedModelChoices(Gorilla.objects.order_by('pk'))
    assert len(unsearchable.load(offset=0, request=request)['results']) == 2
    assert unsearchable.load(offset=0, request=request)['has_more'] is False
    assert unsearchable.load(offset=2, request=request) == {'results': [], 'has_more': False}

    for bad_offset in (-1, True, False):
        with pytest.raises(ValueError, match='non-negative integer'):
            unsearchable.load(offset=bad_offset, request=request)
