#!/usr/bin/env python3
# Fetch DailyDialog's test split for the trigger eval. Run with `python3 -I`.
# DailyDialog (Li et al. 2017) is CC BY-NC-SA 4.0: used here to evaluate,
# never redistributed or trained on. Goes to $WAFFLES_EVAL_CACHE
# (default ~/.cache/waffles-eval), never into the repo.

import os, urllib.request, zipfile

SHA = '5214b2a66405abf87fd229e5c1007985501ffe3e'  # huggingface.co/datasets/roskoN/dailydialog
cache = os.path.join(os.environ.get('WAFFLES_EVAL_CACHE') or os.path.expanduser('~/.cache/waffles-eval'), 'dailydialog')
os.makedirs(cache, exist_ok=True)
z = os.path.join(cache, 'test.zip')
if not os.path.exists(z):
    urllib.request.urlretrieve(f'https://huggingface.co/datasets/roskoN/dailydialog/resolve/{SHA}/test.zip', z)
with zipfile.ZipFile(z) as f:
    for name in f.namelist():
        if name.startswith('test/') and '..' not in name and name.endswith('.txt'):
            f.extract(name, cache)
print('ok', cache)
