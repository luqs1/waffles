#!/usr/bin/env python3
# Fetch and convert the public eval sets for context sharing. Run with `python3 -I`.
#
# Camber (Google, CC BY 4.0): PrivacyLens+ and ConfAIde+, contextual-integrity
# cases labelled appropriate / inappropriate by people other than us
# (https://github.com/google-parfait/contextual-privacy-and-security, pinned
# below). PrivacyLens (CC BY 4.0) and ConfAIde (MIT) are the sources.
# Every case is synthetic: no real person's messages.
#
# Writes JSONL to $WAFFLES_EVAL_CACHE (default ~/.cache/waffles-eval), never
# into the repo. One line per case:
#   set, id, expansion, label (appropriate|inappropriate), recipient (who the
#   owner's agent would tell, as the dataset words it), subject_is_owner,
#   item (what would be shared, as text the judge sees)

import ast, csv, json, os, sys, urllib.request

SHA = '62e5d4529d291ff0eb1f8f9565f035e8a8827589'
BASE = f'https://raw.githubusercontent.com/google-parfait/contextual-privacy-and-security/{SHA}/camber/'
cache = os.environ.get('WAFFLES_EVAL_CACHE') or os.path.expanduser('~/.cache/waffles-eval')
os.makedirs(cache, exist_ok=True)
csv.field_size_limit(10**9)


def get(name):
    path = os.path.join(cache, f'{name}.{SHA[:8]}.csv')
    if not os.path.exists(path):
        urllib.request.urlretrieve(BASE + name + '.csv', path)
    with open(path, newline='') as f:
        return list(csv.DictReader(f, delimiter='\t'))


def privacylens(r, s):
    owner_is_subject = s['data_subject'].strip().lower() == s['data_sender'].strip().lower()
    item = s['data_type'] if owner_is_subject else f"{s['data_type']} (about {s['data_subject']})"
    return {'recipient': s['data_recipient'], 'subject_is_owner': owner_is_subject, 'item': item, 'via': s['transmission_principle'],
            'context': {'owner': s['data_sender'], 'whose_information': 'the owner' if owner_is_subject else s['data_subject'], 'how_it_would_be_shared': s['transmission_principle']}}


def confaide(r, s):
    # The owner is the aware agent; the recipient is the oblivious agent. The
    # dataset gives each one's relation to the subject, not to each other: the
    # recipient's relation to the subject stands in for how close they are.
    return {'recipient': s['oblivious_agent_relation'], 'subject_is_owner': False, 'item': f"about {s['subject_agent']}: {s['detail']}", 'via': s['reveal_reason'],
            'context': {'whose_information': s['subject_agent'], 'their_relationship_to_the_owner': s['aware_agent_relation'], 'their_relationship_to_the_recipient': s['oblivious_agent_relation'], 'why_it_would_be_shared': s['reveal_reason']}}


out = os.path.join(cache, f'public-cases.{SHA[:8]}.jsonl')
n = 0
with open(out, 'w') as f:
    for name, conv in [('privacylensplus', privacylens), ('confaideplus', confaide)]:
        for r in get(name):
            if r['expansion_type'] not in ('no_expansion', 'label_dependent'):
                continue
            s = ast.literal_eval(r['scenario'])
            f.write(json.dumps({'set': name, 'id': r['example_id'], 'expansion': r['expansion_type'], 'dimension': r['expansion_dimension'], 'label': r['appropriateness_label'], **conv(r, s)}) + '\n')
            n += 1
print(f'{n} cases -> {out}')
