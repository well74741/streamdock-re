"""核对当前源码的精简版免安装包，必须从真实exe父进程检查灯效宿主。

    python -B tools/verify_portable.py [zip路径]

无设备测试：不会启动SDK、不构造用户App，不采集声音；临时目录用完删除。
精简版不带插件体系（无 mcp / 图标库 / 相册 / 灯效库 / 官方同步），只保留内置时钟。
"""
import ast
import hashlib
import json
import marshal
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import zipfile

from PyInstaller.archive.readers import CArchiveReader

ROOT = Path(__file__).resolve().parents[1]
UI_FILES = ('app.js', 'index.html', 'style.css',
            'effect-host.html', 'effect-runtime.js', 'effect-worker.js', 'effect-clock.js')
PY_MODULES = ('app_effects', 'app_effect_scenes', 'app_lighting', 'app_media',
              'app_pages', 'app_render', 'app_scenes', 'app_scene_keys', 'wssdk', 'core')


def canonical(code):
    def value(item):
        if isinstance(item, types.CodeType): return canonical(item)
        if isinstance(item, tuple): return tuple(value(v) for v in item)
        return item
    return (code.co_code, tuple(value(c) for c in code.co_consts), code.co_names, code.co_varnames,
            code.co_freevars, code.co_cellvars, code.co_flags, code.co_argcount,
            code.co_posonlyargcount, code.co_kwonlyargcount)


def source_code(path):
    return canonical(compile(path.read_text(encoding='utf-8-sig'), str(path), 'exec', dont_inherit=True))


def run_child(args, env):
    child = subprocess.Popen(args, cwd=str(ROOT), env=env)
    try:
        return child.wait(timeout=30)
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)


def main():
    tree = ast.parse((ROOT/'app/version.py').read_text(encoding='utf-8-sig'))
    version = next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(t, ast.Name) and t.id == 'VERSION' for t in node.targets))
    source = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT/f'dist/release/M18Console-Portable-{version}.zip'
    with tempfile.TemporaryDirectory(prefix='m18-package-check-') as temp:
        folder = Path(temp)
        package = folder/'package'
        package.mkdir()
        with zipfile.ZipFile(source) as archive:
            assert archive.testzip() is None, 'ZIP CRC错误'
            names = set(archive.namelist())
            assert 'M18Console.exe' in names
            # 精简版：不随包插件 / MCP / 预设相册 / 默认场景
            assert not any(n.startswith(('mcp/', '_internal/mcp/', '_internal/builtin-plugins/',
                                         '_internal/presets/', '_internal/official-mirror/')) for n in names), '包里混进了精简版不该带的东西'
            assert not any('m18-mcp' in n or 'official.py' in n or 'audio_loopback' in n for n in names), '包里混进了已移除模块'
            for name in UI_FILES:
                assert archive.read('_internal/ui/' + name) == (ROOT/'app/ui'/name).read_bytes(), name
            for dead in ('gif-clock.js', 'effect-editor.js', 'effect-pad.js', 'plugin-host.html', 'pi-frame.html'):
                assert '_internal/ui/' + dead not in names, dead
            assert not any('/myicons/' in n or '/assets/library/' in n or '/assets/uploads/' in n for n in names)
            for name in names:
                assert not Path(name).is_absolute() and '..' not in Path(name).parts, name
            archive.extractall(package)
        print('ZIP、前端资产一致；无插件/MCP/预设残留，无用户素材。')
        exe = CArchiveReader(str(package/'M18Console.exe'))
        pyz = exe.open_embedded_archive(next(n for n in exe.toc if n.endswith('.pyz')))
        for name in PY_MODULES:
            assert canonical(pyz.extract(name)) == source_code(ROOT/'app'/f'{name}.py'), name
        for dead in ('app_catalog', 'app_plugins', 'pluginhost', 'official', 'audio_loopback', 'mcp_server'):
            assert dead not in pyz.toc, '冻结包里还有已移除模块 ' + dead
        assert canonical(marshal.loads(exe.extract('server'))) == source_code(ROOT/'app/server.py')
        assert 'concurrent.futures.thread' in pyz.toc
        print('冻结后端/主程序与当前源码一致，已移除模块不在包里。')
        env = dict(os.environ, M18_DATA_DIR=str(folder/'data'))
        assert run_child([str(package/'M18Console.exe'), '--help'], env) == 0
        # 必须测试真实exe父进程，不能只在Python中解包执行字节码。
        for label, compat in [('普通启动', False), ('资源管理器兼容层', True)]:
            child_env = {k: v for k, v in env.items() if k.upper() != '__COMPAT_LAYER'}
            if compat: child_env['__COMPAT_LAYER'] = 'DetectorsAppHealth'
            result = folder/('compat.json' if compat else 'normal.json')
            code = run_child([str(package/'M18Console.exe'), '--check-effect-host', str(result)], child_env)
            report = json.loads(result.read_text(encoding='utf-8'))
            assert code == 0 and report['ok'] and report['frozen'] and report['frames'] > 0, report
            assert report['parentCompatibilityLayer'] == compat, report
            print(f'{label}：真实免安装宿主启动/Worker产帧通过，父环境未改，无设备接管。')
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    source.with_name(source.name+'.sha256').write_text(digest+'  '+source.name+'\n', encoding='ascii')
    print('SHA256', digest)
    print('验证完成', source, round(source.stat().st_size/1048576, 1), 'MB')


if __name__ == '__main__': main()
