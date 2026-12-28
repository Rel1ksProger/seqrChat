@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo [1/3] Установка зависимостей сборки (PyInstaller, Pillow)...
python -m pip install --disable-pip-version-check --quiet pyinstaller pillow
if errorlevel 1 (
  echo Не удалось установить PyInstaller/Pillow.
  pause
  exit /b 1
)

echo [2/3] Генерация иконки...
python generate_icon.py
if errorlevel 1 (
  echo Не удалось сгенерировать иконку.
  pause
  exit /b 1
)

echo [3/3] Сборка seqrChat.exe...
python -m PyInstaller --noconfirm --clean --onefile --windowed ^
  --name seqrChat ^
  --icon "%~dp0static\app.ico" ^
  --add-data "%~dp0static;static" ^
  --distpath dist-windows ^
  --workpath "%TEMP%\seqrchat-pyi-build" ^
  --specpath "%TEMP%\seqrchat-pyi-spec" ^
  desktop.py
if errorlevel 1 (
  echo Сборка не удалась.
  pause
  exit /b 1
)
echo Готово: dist-windows\seqrChat.exe
pause
