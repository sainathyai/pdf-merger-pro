from flask import Blueprint, render_template

main_bp = Blueprint('main', __name__)

# One entry per tool: (endpoint, label, short description, SVG path data).
# Drives the navbar, the mobile menu and the home page cards.
TOOLS = [
    ('main.merge', 'Merge', 'Combine several PDFs into one. Drag to set the order.',
     '<path d="M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18"/>'),
    ('main.split', 'Split', 'Pick pages and save them as a new PDF.',
     '<rect x="3" y="3" width="8" height="18" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/>'),
    ('main.reorder', 'Reorder', 'Drag pages into a new order and save.',
     '<path d="M4 6h16M4 12h16M4 18h16" stroke-linecap="round"/><path d="M18 3l3 3-3 3M6 21l-3-3 3-3" stroke-linecap="round" stroke-linejoin="round"/>'),
    ('main.edit', 'Edit', 'Add or replace text, fill forms, highlight, draw and add images.',
     '<path d="M12 20h9" stroke-linecap="round"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" stroke-linejoin="round"/>'),
    ('main.sign', 'Sign', 'Draw, type or upload your signature and place it.',
     '<path d="M3 17c3 0 4-11 7-11s-1 10 2 10 2-4 4-4 1 3 5 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 21h18" stroke-linecap="round"/>'),
]


@main_bp.app_context_processor
def inject_tools():
    return {'tools': TOOLS}


@main_bp.route('/')
def index():
    return render_template('index.html')


@main_bp.route('/tool')
def tool():
    return render_template('tool.html', mode='all')


@main_bp.route('/merge')
def merge():
    return render_template('tool.html', mode='merge')


@main_bp.route('/split')
def split():
    return render_template('tool.html', mode='split')


@main_bp.route('/reorder')
def reorder():
    return render_template('tool.html', mode='reorder')


@main_bp.route('/edit')
def edit():
    return render_template('edit.html', mode='edit')


@main_bp.route('/sign')
def sign():
    return render_template('edit.html', mode='sign')
