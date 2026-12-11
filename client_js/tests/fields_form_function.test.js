import {describe, expect, test} from "bun:test"
import Alpine from "alpinejs"
import GlueClient from "../src/client"
import {GlueRelationAttribute} from "../src/proxies/attributes"
import {attributeResponse, createEntry, createPolicyToken} from "./testUtils"

describe('field-backed proxy facades', () => {
    test('exposes field errors, primitive conversion, and stable identity', () => {
        const client = new GlueClient({objects: [createEntry({
            computedData: {value_attributes: {name: {errors: ['Required']}}},
        })]})
        const proxy = client.model.gorilla
        const field = proxy.$fields.name

        expect(field.hasErrors).toBeTrue()
        expect(field.errorText).toBe('Required')
        expect(String(field)).toBe('Koko')
        expect(proxy.$pk).toBe(1)

        proxy.name = 'Ndume'
        expect(proxy.$fields.name).toBe(field)
        expect(field.value).toBe('Ndume')
    })

    test('uses the full static field path for computed errors', () => {
        const manifest = createEntry({
            policy: {state_snapshot: {profile_name: ''}},
            staticData: {value_attributes: {
                'profile.name': {value_path: 'profile_name', type: 'CharField', editable: true},
            }},
            computedData: {value_attributes: {'profile.name': {errors: ['Required']}}},
        })
        const proxy = new GlueClient({objects: [manifest]}).model.gorilla

        expect(proxy.$fields['profile.name'].errors).toEqual(['Required'])
        expect(proxy.profile.name).toBe('')
    })

    test('form proxies share the field-backed contract', () => {
        const form = createEntry({policy: {
            name: 'profile', namespace: 'form', address: 'profile#test',
            state_snapshot: {name: 'Koko'},
        }})
        const proxy = new GlueClient({objects: [form]}).form.profile

        proxy.$fields.name.value = 'Michael'

        expect(proxy.name).toBe('Michael')
        expect(proxy.hasErrors()).toBeFalse()
    })

    test('a derived value at path `fields` is a value, apart from presentation output', () => {
        const manifest = createEntry({
            policy: {
                name: 'profile', namespace: 'form', address: 'profile#test',
                state_snapshot: {name: 'Koko'},
            },
            staticData: {value_attributes: {fields: {value_path: 'fields', editable: false}}},
            computedData: {
                values: {fields: ['name', 'birthday']},
                value_attributes: {name: {errors: ['Required']}},
            },
        })
        const proxy = new GlueClient({objects: [manifest]}).form.profile

        expect(proxy.fields).toEqual(['name', 'birthday'])
        expect(proxy.$fields.name.errors).toEqual(['Required'])
        expect(proxy.$fields.fields.errors).toEqual([])
        expect(proxy.hasErrors()).toBeTrue()
    })

    test('choice fields expose single and multiple selection helpers', () => {
        const manifest = createEntry({
            policy: {state_snapshot: {status: 'open', tags: ['a']}},
            staticData: {value_attributes: {
                status: {
                    value_path: 'status', type: 'ChoiceField', editable: true,
                    choices: [{value: 'open', label: 'Open'}, {value: 'closed', label: 'Closed'}],
                },
                tags: {
                    value_path: 'tags', type: 'MultipleChoiceField', editable: true,
                    choices: [{value: 'a', label: 'A'}, {value: 'b', label: 'B'}],
                },
            }},
        })
        const fields = new GlueClient({objects: [manifest]}).model.gorilla.$fields

        expect(fields.status.selectedChoice.label).toBe('Open')
        fields.tags.toggleChoice('b')
        expect(fields.tags.selectedValues).toEqual(['a', 'b'])
        fields.tags.removeChoice('a')
        expect(fields.tags.selectedChoices.map(choice => choice.label)).toEqual(['B'])
    })

    test('relation fields load and share choices by cache key', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skill: 1},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        let calls = 0
        client.http.sendAttributeRequest = async request => {
            calls++
            expect(request.kwargs).toEqual({field_name: 'skill'})
            return attributeResponse('gorilla#test', {result: {results: [{value: 1, label: 'Climbing'}]}})
        }

        const first = client.model.gorilla.$fields.skill
        await first.ensureChoices()
        expect(first.selectedChoice.label).toBe('Climbing')
        expect(await first.ensureChoices()).toEqual([{value: 1, label: 'Climbing'}])
        expect(calls).toBe(1)
    })

    test('relation fields reload cached choices in server order and update shared fields', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const firstEntry = createEntry({
            policy: {
                name: 'first_gorilla', address: 'first_gorilla#test',
                state_snapshot: {skill: 1},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'reload-skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        })
        const secondEntry = createEntry({
            policy: {
                name: 'second_gorilla', address: 'second_gorilla#test',
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'reload-skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        })
        const client = new GlueClient({objects: [firstEntry, secondEntry]})
        let serverChoices = [{value: 1, label: 'Climbing'}]
        let calls = 0
        client.http.sendAttributeRequest = async request => {
            calls++
            return attributeResponse(request.address, {result: {results: serverChoices}})
        }

        const first = client.model.first_gorilla.$fields.skill
        const second = client.model.second_gorilla.$fields.skill
        await first.ensureChoices()
        await second.ensureChoices()
        expect(calls).toBe(1)

        serverChoices = [
            {value: 2, label: 'Bouldering'},
            {value: 1, label: 'Climbing'},
        ]
        const reloaded = await first.reloadChoices()

        expect(calls).toBe(2)
        expect(reloaded).toEqual(serverChoices)
        expect(first.choices).toEqual(serverChoices)
        expect(second.choices).toEqual(serverChoices)

        await second.ensureChoices()
        expect(calls).toBe(2)
    })

    test('stale ensureChoices and overlapping reloadChoices ignore superseded responses', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const entries = ['first', 'second', 'third'].map(prefix => createEntry({
            policy: {
                name: `${prefix}_gorilla`,
                address: `${prefix}_gorilla#test`,
                state_snapshot: {skill: 1},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'race-skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        }))
        const client = new GlueClient({objects: entries})
        const pending = []
        client.http.sendAttributeRequest = request => new Promise(resolve => {
            pending.push({address: request.address, resolve})
        })

        const first = client.model.first_gorilla.$fields.skill
        const second = client.model.second_gorilla.$fields.skill
        const third = client.model.third_gorilla.$fields.skill
        const ensurePromise = first.ensureChoices()
        const firstReload = second.reloadChoices()
        const secondReload = third.reloadChoices()
        await Promise.resolve()
        expect(pending).toHaveLength(3)

        // Newest reload resolves first.
        pending[2].resolve(attributeResponse(pending[2].address, {result: {results: [{value: 3, label: 'Newest'}]}}))
        await secondReload
        expect(first.choices).toEqual([{value: 3, label: 'Newest'}])
        expect(second.choices).toEqual([{value: 3, label: 'Newest'}])
        expect(third.choices).toEqual([{value: 3, label: 'Newest'}])

        // Earlier ensureChoices and first reload settle afterwards and must be ignored.
        pending[0].resolve(attributeResponse(pending[0].address, {result: {results: [{value: 1, label: 'Stale Ensure'}]}}))
        pending[1].resolve(attributeResponse(pending[1].address, {result: {results: [{value: 2, label: 'Stale Reload'}]}}))
        await Promise.all([ensurePromise, firstReload])

        expect(first.choices).toEqual([{value: 3, label: 'Newest'}])
        expect(second.choices).toEqual([{value: 3, label: 'Newest'}])
        expect(third.choices).toEqual([{value: 3, label: 'Newest'}])
    })

    test('failed reloadChoices preserves prior loaded choices and does not reset loaded flag', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skill: 1},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'failed-reload-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        let calls = 0
        client.http.sendAttributeRequest = async () => {
            calls++
            if (calls === 1) {
                return attributeResponse('gorilla#test', {result: {results: [{value: 1, label: 'Climbing'}]}} )
            }
            throw new Error('Server unavailable')
        }

        const field = client.model.gorilla.$fields.skill
        await field.ensureChoices()
        expect(field.choices).toEqual([{value: 1, label: 'Climbing'}])

        await expect(field.reloadChoices()).rejects.toThrow('Server unavailable')

        expect(field.choices).toEqual([{value: 1, label: 'Climbing'}])
        expect(calls).toBe(2)
        await field.ensureChoices()
        expect(calls).toBe(2)
    })

    test('search results retain a selected relation after search clears', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'search-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: {results: [{value: 2, label: 'Drumming'}]},
        })
        const field = client.model.gorilla.$fields.skill

        await field.searchChoices('Drum')
        field.value = 2
        field.clearSearch()

        expect(field.selectedChoice).toEqual({value: 2, label: 'Drumming'})
    })

    test('overridden relation choices survive a response that refreshes the field', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {project: 93},
                attributes: ['project', 'project_is_billable'],
            },
            staticData: {
                value_attributes: {project: {
                    value_path: 'project', type: 'ModelChoiceField', editable: true,
                    choices: [], choice_model_path: 'app.Project',
                }},
                callables: {project_is_billable: {allowed_arguments: ['project_id']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {result: false})
        const proxy = client.model.gorilla
        const field = proxy.$fields.project

        field.overrideChoices([{value: 93, label: 'Enterprise CRM'}])
        await proxy.project_is_billable({project_id: 93})

        expect(proxy.$fields.project).toBe(field)
        expect(field.choices).toEqual([{value: 93, label: 'Enterprise CRM'}])
        expect(field.selectedChoice.label).toBe('Enterprise CRM')
    })

    test('static replacement removes obsolete fields and callables', () => {
        const client = new GlueClient({objects: [createEntry()]})
        const proxy = client.model.gorilla
        const replacement = {
            address: 'gorilla#test',
            policy_token: createPolicyToken({
                address: 'gorilla#test', attributes: ['name'], state_snapshot: {name: 'Koko'},
            }),
            static_data: {
                value_attributes: {name: {value_path: 'name', type: 'CharField', editable: true}},
            },
            computed_data: {},
        }

        client.loadObjects([replacement])

        expect('birthday' in proxy).toBeFalse()
        expect('save' in proxy).toBeFalse()
        expect(proxy.$fields.birthday).toBeUndefined()
    })

    test('exposes a stable key from the primary key, falling back to the name', () => {
        const row = new GlueClient({objects: [createEntry({})]}).model.gorilla

        expect(row.$key).toBe(1)

        const draft = new GlueClient({objects: [createEntry({policy: {
            name: 'new_gorilla', address: 'new_gorilla#test',
            identity: {target_pk: null}, state_snapshot: {name: ''},
        }})]}).model.new_gorilla

        expect(draft.$pk).toBeUndefined()
        expect(draft.$key).toBe('new_gorilla')
    })

    test('relation multiple-choice fields expose pk-based selection helpers', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skills: [1]},
                attributes: ['skills', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skills: {
                    value_path: 'skills', type: 'ManyToManyField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'skills-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {result: {results: [
            {value: 1, label: 'Climbing'},
            {value: 2, label: 'Grappling'},
        ]}})
        const field = client.model.gorilla.$fields.skills

        expect(field.selectedPks).toEqual([1])
        expect(field.hasChoiceSelected(1)).toBeTrue()
        expect(field.hasChoiceSelected(2)).toBeFalse()

        await field.ensureChoices()
        expect(field.selectedChoices.map(choice => choice.label)).toEqual(['Climbing'])
        field.addChoice(2)
        expect(field.selectedPks).toEqual([1, 2])
        field.addChoice(2)
        expect(field.selectedPks).toEqual([1, 2])
        expect(field.selectedChoices.map(choice => choice.label)).toEqual(['Climbing', 'Grappling'])
        field.toggleChoice(1)
        expect(field.selectedPks).toEqual([2])
        expect(field.selectedChoices.map(choice => choice.label)).toEqual(['Grappling'])
        expect(field.hasChoiceSelected(1)).toBeFalse()
    })

    test('loadMoreChoices paginates unfiltered choices, shares pages by cache key, and stops when exhausted', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const firstEntry = createEntry({
            policy: {
                name: 'first_gorilla', address: 'first_gorilla#test',
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'paged-skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search', 'offset']}},
            },
        })
        const secondEntry = createEntry({
            policy: {
                name: 'second_gorilla', address: 'second_gorilla#test',
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'paged-skill-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search', 'offset']}},
            },
        })
        const client = new GlueClient({objects: [firstEntry, secondEntry]})
        const requests = []
        let resolvePage2
        client.http.sendAttributeRequest = async request => {
            requests.push(request.kwargs)
            if (request.kwargs.offset === 2) {
                return await new Promise(resolve => { resolvePage2 = resolve })
            }
            return attributeResponse(request.address, {
                result: {
                    results: [{value: 1, label: 'Climbing'}, {value: 2, label: 'Grappling'}],
                    has_more: true,
                },
            })
        }

        const first = client.model.first_gorilla.$fields.skill
        const second = client.model.second_gorilla.$fields.skill

        await first.ensureChoices()
        await second.ensureChoices()
        expect(requests).toEqual([{field_name: 'skill'}])
        expect(first.hasMoreChoices).toBeTrue()
        expect(second.hasMoreChoices).toBeTrue()

        const loadingTransitions = []
        const stopEffect = Alpine.effect(() => {
            loadingTransitions.push({
                count: first.choices.length,
                hasMore: first.hasMoreChoices,
                loadingMore: first.isLoadingMoreChoices,
            })
        })

        // Concurrent loadMoreChoices deduplicates and updates shared fields.
        const page2A = first.loadMoreChoices()
        const page2B = second.loadMoreChoices()
        expect(page2A).toBe(page2B)
        expect(first.isLoadingMoreChoices).toBeTrue()
        expect(second.isLoadingMoreChoices).toBeTrue()

        await new Promise(resolve => setTimeout(resolve, 0))
        resolvePage2(attributeResponse('first_gorilla#test', {
            result: {
                results: [{value: 2, label: 'Grappling (Updated)'}, {value: 3, label: 'Striking'}],
                has_more: false,
            },
        }))
        await Promise.all([page2A, page2B])
        stopEffect()

        expect(requests).toEqual([
            {field_name: 'skill'},
            {field_name: 'skill', offset: 2},
        ])
        expect(first.choices).toEqual([
            {value: 1, label: 'Climbing'},
            {value: 2, label: 'Grappling (Updated)'},
            {value: 3, label: 'Striking'},
        ])
        expect(second.choices).toEqual(first.choices)
        expect(first.hasMoreChoices).toBeFalse()
        expect(second.hasMoreChoices).toBeFalse()
        expect(first.isLoadingMoreChoices).toBeFalse()
        expect(loadingTransitions.some(entry => entry.loadingMore === true)).toBeTrue()
        expect(loadingTransitions.at(-1)).toEqual({
            count: 3,
            hasMore: false,
            loadingMore: false,
        })

        // Further calls are no-ops once exhausted.
        await first.loadMoreChoices()
        expect(requests).toHaveLength(2)
    })

    test('loadMoreChoices paginates active search results independently of unfiltered cache and ignores stale responses', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'paged-search-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search', 'offset']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        const requests = []
        let resolveStaleSearchPage2
        client.http.sendAttributeRequest = async request => {
            requests.push(request.kwargs)
            const {search, offset} = request.kwargs
            if (!search) {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 1, label: 'Default 1'}], has_more: true},
                })
            }
            if (search === 'st' && offset === 1) {
                return await new Promise(resolve => { resolveStaleSearchPage2 = resolve })
            }
            if (search === 'st') {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 10, label: 'Striking'}], has_more: true},
                })
            }
            if (search === 'gr' && !offset) {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 20, label: 'Grappling'}], has_more: true},
                })
            }
            return attributeResponse('gorilla#test', {
                result: {results: [{value: 21, label: 'Grabbing'}], has_more: false},
            })
        }

        const field = client.model.gorilla.$fields.skill
        await field.ensureChoices()
        expect(field.hasMoreChoices).toBeTrue()

        await field.searchChoices('st')
        expect(field.hasMoreChoices).toBeTrue()
        const stalePage2 = field.loadMoreChoices()
        expect(field.isLoadingMoreChoices).toBeTrue()

        await new Promise(resolve => setTimeout(resolve, 0))
        // Starting a newer search supersedes the in-flight page-2 request.
        const grSearch = field.searchChoices('gr')
        expect(field.isLoadingMoreChoices).toBeFalse()

        resolveStaleSearchPage2(attributeResponse('gorilla#test', {
            result: {results: [{value: 99, label: 'Stale'}], has_more: false},
        }))
        await Promise.all([stalePage2, grSearch])
        expect(field.hasMoreChoices).toBeTrue()
        expect(field.choices).toEqual([{value: 20, label: 'Grappling'}])

        await field.loadMoreChoices()
        expect(field.choices).toEqual([
            {value: 20, label: 'Grappling'},
            {value: 21, label: 'Grabbing'},
        ])
        expect(field.hasMoreChoices).toBeFalse()

        field.clearSearch()
        expect(field.choices).toEqual([{value: 1, label: 'Default 1'}])
        expect(field.hasMoreChoices).toBeTrue()
        expect(requests).toEqual([
            {field_name: 'skill'},
            {field_name: 'skill', search: 'st'},
            {field_name: 'skill', search: 'st', offset: 1},
            {field_name: 'skill', search: 'gr'},
            {field_name: 'skill', search: 'gr', offset: 1},
        ])
    })

    test('reloadChoices, overrideChoices, failed loadMoreChoices, and manyRelation handle pagination edge cases', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skills: []},
                attributes: ['skills', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skills: {
                    value_path: 'skills', type: 'ManyToManyField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'paged-m2m-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search', 'offset']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        let resolveSlowPage2
        let mode = 'page1'
        client.http.sendAttributeRequest = async request => {
            if (mode === 'page1') {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 1, label: 'Climbing'}], has_more: true},
                })
            }
            if (mode === 'slowPage2') {
                return await new Promise(resolve => { resolveSlowPage2 = resolve })
            }
            if (mode === 'reload') {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 2, label: 'Fresh'}], has_more: true},
                })
            }
            if (mode === 'failPage2') {
                throw new Error('Network down')
            }
            return attributeResponse('gorilla#test', {
                result: {results: [{value: 3, label: 'Recovered'}], has_more: false},
            })
        }

        const field = client.model.gorilla.$fields.skills
        await field.ensureChoices()

        // Failed loadMoreChoices keeps loaded choices + hasMoreChoices and lets next call retry the same offset.
        mode = 'failPage2'
        await expect(field.loadMoreChoices()).rejects.toThrow('Network down')
        expect(field.isLoadingMoreChoices).toBeFalse()
        expect(field.hasMoreChoices).toBeTrue()
        expect(field.choices).toEqual([{value: 1, label: 'Climbing'}])

        // In-flight loadMoreChoices superseded by reloadChoices must not clobber reloaded choices.
        mode = 'slowPage2'
        const slowPage2 = field.loadMoreChoices()
        await new Promise(resolve => setTimeout(resolve, 0))
        mode = 'reload'
        const reloaded = field.reloadChoices()
        expect(field.isLoadingMoreChoices).toBeFalse()
        resolveSlowPage2(attributeResponse('gorilla#test', {
            result: {results: [{value: 99, label: 'Stale Page 2'}], has_more: false},
        }))
        await Promise.all([slowPage2, reloaded])
        expect(field.choices).toEqual([{value: 2, label: 'Fresh'}])
        expect(field.hasMoreChoices).toBeTrue()

        mode = 'recoverPage2'
        await field.loadMoreChoices()
        expect(field.choices).toEqual([
            {value: 2, label: 'Fresh'},
            {value: 3, label: 'Recovered'},
        ])
        expect(field.hasMoreChoices).toBeFalse()

        field.addChoice(3)
        expect(field.selectedChoices).toEqual([{value: 3, label: 'Recovered'}])

        field.overrideChoices([{value: 10, label: 'Custom'}])
        expect(field.hasMoreChoices).toBeFalse()
        await field.loadMoreChoices()
        expect(field.choices).toEqual([{value: 10, label: 'Custom'}])
    })

    test('loadMoreChoices propagates hasMoreChoices and isLoadingMoreChoices reactivity without tracking choices', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'reactive-x-show-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'search', 'offset']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        let resolvePage2
        let callCount = 0
        client.http.sendAttributeRequest = async () => {
            callCount += 1
            if (callCount === 1) {
                return attributeResponse('gorilla#test', {
                    result: {results: [{value: 1, label: 'Climbing'}], has_more: true},
                })
            }
            return await new Promise(resolve => { resolvePage2 = resolve })
        }

        const field = client.model.gorilla.$fields.skill
        await field.ensureChoices()

        const transitions = []
        const stopEffect = Alpine.effect(() => {
            transitions.push({
                hasMore: field.hasMoreChoices,
                loadingMore: field.isLoadingMoreChoices,
            })
        })

        window.__testRelationField = field
        document.body.innerHTML = `
            <div id="wrap" x-data="{field: window.__testRelationField}" x-show="field.hasMoreChoices || field.isLoadingMoreChoices">
                <button id="btn" x-show="!field.isLoadingMoreChoices && field.hasMoreChoices">Load more</button>
            </div>
        `
        try {
            const wrap = document.getElementById('wrap')
            const btn = document.getElementById('btn')
            Alpine.initTree(wrap)
            await Alpine.nextTick()

            expect(wrap.style.display).not.toBe('none')
            expect(btn.style.display).not.toBe('none')

            const page2 = field.loadMoreChoices()
            await Alpine.nextTick()

            expect(wrap.style.display).not.toBe('none')
            expect(btn.style.display).toBe('none')

            resolvePage2(attributeResponse('gorilla#test', {
                result: {results: [{value: 2, label: 'Grappling'}], has_more: false},
            }))
            await page2
            await Alpine.nextTick()

            expect(wrap.style.display).toBe('none')
            expect(btn.style.display).toBe('none')
            expect(GlueRelationAttribute.loadingCache.get('reactive-x-show-cache').fields.size).toBe(1)
            expect(transitions).toEqual([
                {hasMore: true, loadingMore: false},
                {hasMore: true, loadingMore: true},
                {hasMore: false, loadingMore: true},
                {hasMore: false, loadingMore: false},
            ])
        } finally {
            stopEffect()
            delete window.__testRelationField
            document.body.innerHTML = ''
        }
    })

    test('disposing a proxy removes relation attributes from loadingCache, loadMoreChoices joins in-flight reloadChoices, and searchChoices guards missing callable', async () => {
        GlueRelationAttribute.loadingCache.clear()
        const manifest = createEntry({
            policy: {
                name: 'ephemeral_gorilla',
                address: 'ephemeral_gorilla#test',
                state_snapshot: {skill: null},
                attributes: ['skill', 'foreign_key_choices'],
            },
            staticData: {
                value_attributes: {skill: {
                    value_path: 'skill', type: 'ModelChoiceField', editable: true,
                    choice_model_path: 'app.Skill', choices_cache_key: 'dispose-and-reload-cache',
                }},
                callables: {foreign_key_choices: {allowed_arguments: ['field_name', 'offset']}},
            },
        })
        const client = new GlueClient({objects: [manifest]})
        const proxy = client.model.ephemeral_gorilla
        const field = proxy.$fields.skill

        let resolveInitial
        let resolveReload
        const calls = []
        client.http.sendAttributeRequest = req => {
            calls.push(req.kwargs)
            return new Promise(resolve => {
                if (calls.length === 1) resolveInitial = resolve
                else resolveReload = resolve
            })
        }

        const initialPromise = field.ensureChoices()
        await Promise.resolve()
        resolveInitial(attributeResponse('ephemeral_gorilla#test', {
            result: {results: [{value: 1, label: 'Signing'}], has_more: true},
        }))
        await initialPromise
        expect(GlueRelationAttribute.loadingCache.get('dispose-and-reload-cache').fields.size).toBe(1)

        // Calling loadMoreChoices while reloadChoices is in flight joins reloadChoices instead of using stale offset.
        const reloadPromise = field.reloadChoices()
        const loadMoreDuringReload = field.loadMoreChoices()
        await Promise.resolve()
        expect(calls).toHaveLength(2)
        expect(calls[1]).toEqual({field_name: 'skill'})
        resolveReload(attributeResponse('ephemeral_gorilla#test', {
            result: {results: [{value: 2, label: 'Painting'}], has_more: false},
        }))
        await Promise.all([reloadPromise, loadMoreDuringReload])
        expect(field.choices).toEqual([{value: 2, label: 'Painting'}])

        // Disposing the proxy unsubscribes the field from static loadingCache without losing cached choices data.
        proxy.$dispose()
        expect(GlueRelationAttribute.loadingCache.get('dispose-and-reload-cache').fields.size).toBe(0)
        expect(GlueRelationAttribute.loadingCache.get('dispose-and-reload-cache').choices).toEqual([
            {value: 2, label: 'Painting'},
        ])

        // Relation field without foreign_key_choices callable handles searchChoices safely.
        const noCallableClient = new GlueClient({objects: [createEntry({
            policy: {name: 'no_cb', address: 'no_cb#test', state_snapshot: {skill: null}, attributes: ['skill']},
            staticData: {
                value_attributes: {skill: {value_path: 'skill', type: 'ModelChoiceField', editable: true, choice_model_path: 'app.Skill'}},
                callables: {},
            },
        })]})
        expect(await noCallableClient.model.no_cb.$fields.skill.searchChoices('climb')).toEqual([])
    })
})
