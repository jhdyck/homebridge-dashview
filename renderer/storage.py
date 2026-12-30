import os


def write_atomic(path, content):
    temp = path.with_suffix('.tmp')
    temp.write_text(content)
    os.replace(temp, path)
