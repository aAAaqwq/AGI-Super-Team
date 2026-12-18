"""Validate labeled fields or legacy fenced blocks in copyright filing Markdown."""
import argparse
import json
import re
from pathlib import Path

LIMITS = {'软件开发环境 / 开发工具': (1,50),
          '软件运行支撑环境 / 支持软件': (1,50),
          '开发目的': (1,50), '软件的主要功能': (500,1300),
          '软件的技术特点': (1,100)}

ALIASES = {'软件开发环境 / 开发工具': '软件开发环境/工具',
           '软件运行支撑环境 / 支持软件': '运行支撑环境/支持软件',
           '软件的主要功能': '软件主要功能', '软件的技术特点': '软件技术特点'}


def extract_text(content, field, path):
    alias = ALIASES.get(field, field)
    if field in ('软件开发环境 / 开发工具', '软件运行支撑环境 / 支持软件'):
        labeled = re.findall(r'^' + re.escape(alias) + r'：([^\n]+)$', content, re.M)
    else:
        labeled = re.findall(r'^【' + re.escape(alias) + r'】\s*\n(.*?)(?=^【|\Z)', content, re.M | re.S)
    if labeled:
        if len(labeled) != 1:
            raise ValueError(f'{path}: duplicate field: {field}')
        return labeled[0].strip()
    match = re.search(r'^## ' + re.escape(field) + r'\s*\n(.*?)(?=^## |\Z)', content, re.M | re.S)
    if not match:
        raise ValueError(f'{path}: missing {field}')
    blocks = re.findall(r'^```text\n(.*?)\n```', match.group(1), re.M | re.S)
    if len(blocks) != 1:
        raise ValueError(f'{path}: expected one copy block: {field}')
    return blocks[0]


def validate(path):
    content=Path(path).read_text();counts={}
    for field,(minimum,maximum) in LIMITS.items():
        text=extract_text(content,field,path).replace('\r','').replace('\n','')
        compact=re.sub(r'\s','',text)
        a,b=len(text),len(compact)
        if not minimum<=b<=a<=maximum:raise ValueError(f'{path}: {field}: {a}/{b} outside {minimum}..{maximum}')
        if re.search(r'待填|待确认|待公司|TODO|TBD',text,re.I):raise ValueError(f'{path}: unresolved copy block: {field}')
        counts[field]={'characters':a,'without_whitespace':b,'min':minimum,'max':maximum,'passed':True}
    return {'file':str(Path(path).resolve()),'fields':counts}

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('files',nargs='+');parser.add_argument('--output')
    args=parser.parse_args();report={'counting':'Unicode code points, punctuation and spaces included, line breaks removed; compact count also checked',
                                    'files':[validate(p) for p in args.files]}
    if args.output:Path(args.output).write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(report,ensure_ascii=False,indent=2))
