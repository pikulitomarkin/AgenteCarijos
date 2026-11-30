"""Gera imagens fictícias usadas na bateria de testes (pedido médico e comprovante de consulta).
Rode: python3 tests/fixtures/gerar_imagens.py  (a partir da pasta whatsapp-worker)"""
import os, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter
D = os.path.dirname(os.path.abspath(__file__))
F = '/usr/share/fonts/truetype/dejavu/'
def font(n, s): return ImageFont.truetype(F + n, s)
random.seed(7)

# Pedido médico (foto levemente torta e com ruído, como foto de celular)
img = Image.new('RGB', (1100, 1400), (250, 248, 240))
d = ImageDraw.Draw(img)
d.text((60, 50), 'CLÍNICA EXEMPLO - SOLICITAÇÃO DE EXAMES', font=font('DejaVuSans-Bold.ttf', 36), fill=(20, 40, 90))
d.line((60, 105, 1040, 105), fill=(20, 40, 90), width=3)
y = 150
for t in ['Paciente: Maria Teste da Silva', 'Convênio: Particular', 'Data: 20/11/2026', '', 'Solicito:',
          '1) RX TÓRAX PA E PERFIL', '2) RX COLUNA LOMBO-SACRA AP + PERFIL', '3) ELETROCARDIOGRAMA (ECG)', '',
          'Indicação clínica: dor lombar há 30 dias; avaliação pré-operatória.', '', '',
          'Dr. Fulano Exemplo - CRM-MG 00000', 'Clínico Geral']:
    d.text((70, y), t, font=font('DejaVuSans.ttf', 34), fill=(30, 30, 30)); y += 62
for _ in range(4000):
    x, yy = random.randrange(1100), random.randrange(1400); d.point((x, yy), fill=(200, 200, 190))
img = img.rotate(2.5, expand=True, fillcolor=(120, 120, 120)).filter(ImageFilter.GaussianBlur(0.6))
img.save(os.path.join(D, 'pedido_medico.jpg'), quality=80)

# Print de comprovante/lembrete de consulta
img = Image.new('RGB', (720, 900), (236, 229, 221))
d = ImageDraw.Draw(img)
d.rounded_rectangle((40, 80, 680, 620), 20, fill=(255, 255, 255))
y = 110
for t in ['Clínica Carijós', '', 'Olá, PACIENTE TESTE BATERIA!', 'Sua consulta está marcada:', '',
          'Médico: Dr. Exemplo de Teste', 'Data: 02/12/2026', 'Horário: 08:00', '',
          'Rua dos Carijós, 141 - 6º andar']:
    d.text((70, y), t, font=font('DejaVuSans.ttf', 28), fill=(20, 20, 20)); y += 48
img.save(os.path.join(D, 'comprovante_consulta.png'))
print('ok')
