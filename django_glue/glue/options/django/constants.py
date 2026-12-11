from __future__ import annotations

# Model field internal types that Glue never serializes -- applies to plain
# model-object serialization and to related-model choice output alike.
DEFAULT_EXCLUDED_MODEL_FIELD_TYPES = frozenset({
    'BinaryField',
})

# Default cap on how many matches a searchable Glue.choices() source returns
# per query. Also the default for the public Glue.choices(search_limit=...) arg.
DEFAULT_SEARCH_LIMIT = 25

# Maximum offset a client may request when paginating a searchable Glue.choices()
# source, bounding SQL OFFSET scan depth for large tables.
MAX_CHOICE_OFFSET = 1000

# Maximum number of characters and unique whitespace-separated tokens scored per
# search query, bounding both the SQL parameter size and CASE expression count.
MAX_SEARCH_LENGTH = 200
MAX_SEARCH_WORDS = 8

# Attribute name under which a configured queryset's QuerySetChoiceOptions is
# stashed on its Django Query, so the configuration survives queryset cloning
# and ModelChoiceField assignment.
QUERYSET_CHOICE_OPTIONS_ATTRIBUTE = '_django_glue_queryset_choice_options'
